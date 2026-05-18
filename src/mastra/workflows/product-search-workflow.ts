import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  productSchema,
  searchAmazon,
  searchEbay,
  searchWalmart,
  compareProducts,
} from '../tools/product-search-tools';

// ─── Schemas ───────────────────────────────────────────────────────────────────

const searchPlanSchema = z.object({
  originalQuery: z.string(),
  normalisedQuery: z.string(),
  marketplaces: z.array(z.enum(['amazon', 'ebay', 'walmart'])),
  priceMin: z.number().nullable(),
  priceMax: z.number().nullable(),
  brandPreference: z.string().nullable(),
  requiredFeatures: z.array(z.string()),
  excludedKeywords: z.array(z.string()),
  maxResultsPerMarketplace: z.number().int().min(1).max(10),
  rankingPriority: z.enum(['price', 'quality', 'balanced', 'availability']),
  reasoning: z.string(),
});

const crawlResultSchema = z.object({
  products: z.array(productSchema),
  sourceSummary: z.record(
    z.string(),
    z.object({
      count: z.number(),
      method: z.enum(['native', 'playwright', 'failed', 'skipped']),
    }),
  ),
  errors: z.array(z.string()),
});

const rankedProductSchema = productSchema.extend({
  score: z.number(),
  rank: z.number(),
  valueScore: z.number(),
  priceScore: z.number(),
  qualityScore: z.number(),
});

// ─── Step 1: Parse query into a search plan ────────────────────────────────────

const parsePlanStep = createStep({
  id: 'parse-plan',
  description: 'Uses the Planner Agent to convert a natural language query into a structured search plan',
  inputSchema: z.object({
    query: z.string().describe('Natural language product search query from the user'),
  }),
  outputSchema: searchPlanSchema,
  execute: async ({ inputData, mastra }) => {
    const agent = mastra?.getAgent('plannerAgent');
    if (!agent) throw new Error('plannerAgent not found in Mastra instance');

    const response = await agent.generate([
      { role: 'user', content: inputData.query },
    ], {});

    const text = response.text;
    const jsonMatch = text.match(/```json\s*([\s\S]*?)\s*```/) ?? text.match(/(\{[\s\S]*\})/);
    if (!jsonMatch) throw new Error(`Planner agent did not return valid JSON. Response: ${text}`);

    const plan = JSON.parse(jsonMatch[1]) as z.infer<typeof searchPlanSchema>;
    return searchPlanSchema.parse(plan);
  },
});

// ─── Step 2: Crawl marketplaces ────────────────────────────────────────────────

const crawlMarketplacesStep = createStep({
  id: 'crawl-marketplaces',
  description: 'Searches the specified marketplaces in parallel using native search functions',
  inputSchema: searchPlanSchema,
  outputSchema: crawlResultSchema,
  execute: async ({ inputData }) => {
    const { normalisedQuery, marketplaces, priceMin, priceMax, maxResultsPerMarketplace } = inputData;

    const allProducts: z.infer<typeof productSchema>[] = [];
    const sourceSummary: Record<string, { count: number; method: 'native' | 'playwright' | 'failed' | 'skipped' }> = {};
    const errors: string[] = [];

    async function runSearch(
      name: 'amazon' | 'ebay' | 'walmart',
      fn: () => Promise<{ products: z.infer<typeof productSchema>[]; error: string | null }>,
    ) {
      if (!marketplaces.includes(name)) {
        sourceSummary[name] = { count: 0, method: 'skipped' };
        return;
      }
      try {
        const result = await fn();
        if (result.error) {
          errors.push(`${name}: ${result.error}`);
          sourceSummary[name] = { count: 0, method: 'failed' };
        } else {
          allProducts.push(...result.products);
          sourceSummary[name] = { count: result.products.length, method: 'native' };
        }
      } catch (err) {
        errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        sourceSummary[name] = { count: 0, method: 'failed' };
      }
    }

    await Promise.all([
      runSearch('amazon', () =>
        searchAmazon({ query: normalisedQuery, maxResults: maxResultsPerMarketplace, priceMin, priceMax }),
      ),
      runSearch('ebay', () =>
        searchEbay({ query: normalisedQuery, maxResults: maxResultsPerMarketplace, priceMin, priceMax }),
      ),
      runSearch('walmart', () =>
        searchWalmart({ query: normalisedQuery, maxResults: maxResultsPerMarketplace, priceMin, priceMax }),
      ),
    ]);

    // Deduplicate by normalised title
    const seen = new Set<string>();
    const deduped = allProducts.filter((p) => {
      const key = p.title.toLowerCase().replace(/\s+/g, ' ').trim();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    return { products: deduped, sourceSummary, errors };
  },
});

// ─── Step 3: Rank and compare products ────────────────────────────────────────

const rankProductsStep = createStep({
  id: 'rank-products',
  description: 'Applies multi-criteria scoring to rank products and identify top picks',
  inputSchema: crawlResultSchema.extend({
    rankingPriority: z.enum(['price', 'quality', 'balanced', 'availability']).optional(),
  }),
  outputSchema: z.object({
    rankedProducts: z.array(rankedProductSchema),
    summary: z.string(),
    bestValue: z.string().nullable(),
    bestRated: z.string().nullable(),
    cheapest: z.string().nullable(),
    sourceSummary: z.record(z.string(), z.object({ count: z.number(), method: z.string() })),
    errors: z.array(z.string()),
  }),
  execute: async ({ inputData }) => {
    const { products, sourceSummary, errors, rankingPriority = 'balanced' } = inputData;

    if (products.length === 0) {
      return {
        rankedProducts: [],
        summary: 'No products found across the searched marketplaces.',
        bestValue: null,
        bestRated: null,
        cheapest: null,
        sourceSummary,
        errors,
      };
    }

    const weightMap: Record<string, { priceWeight: number; ratingWeight: number; reviewCountWeight: number; availabilityWeight: number }> = {
      price:        { priceWeight: 0.5,  ratingWeight: 0.25, reviewCountWeight: 0.15, availabilityWeight: 0.1 },
      quality:      { priceWeight: 0.2,  ratingWeight: 0.5,  reviewCountWeight: 0.2,  availabilityWeight: 0.1 },
      balanced:     { priceWeight: 0.35, ratingWeight: 0.35, reviewCountWeight: 0.2,  availabilityWeight: 0.1 },
      availability: { priceWeight: 0.25, ratingWeight: 0.25, reviewCountWeight: 0.1,  availabilityWeight: 0.4 },
    };

    const result = compareProducts({
      products,
      criteria: weightMap[rankingPriority] ?? weightMap.balanced,
    });

    return { ...result, sourceSummary, errors };
  },
});

// ─── Step 4: Generate recommendation ──────────────────────────────────────────

const generateRecommendationStep = createStep({
  id: 'generate-recommendation',
  description: 'Uses the Decision Agent to produce a human-friendly recommendation with explanations',
  inputSchema: z.object({
    rankedProducts: z.array(rankedProductSchema),
    summary: z.string(),
    bestValue: z.string().nullable(),
    bestRated: z.string().nullable(),
    cheapest: z.string().nullable(),
    sourceSummary: z.record(z.string(), z.object({ count: z.number(), method: z.string() })),
    errors: z.array(z.string()),
    originalQuery: z.string().optional(),
    rankingPriority: z.enum(['price', 'quality', 'balanced', 'availability']).optional(),
  }),
  outputSchema: z.object({
    recommendation: z.string(),
    topProducts: z.array(rankedProductSchema),
    sourceSummary: z.record(z.string(), z.object({ count: z.number(), method: z.string() })),
    errors: z.array(z.string()),
  }),
  execute: async ({ inputData, mastra }) => {
    const {
      rankedProducts,
      summary,
      bestValue,
      bestRated,
      cheapest,
      sourceSummary,
      errors,
      originalQuery,
      rankingPriority,
    } = inputData;

    if (rankedProducts.length === 0) {
      return {
        recommendation: [
          `## No Products Found`,
          ``,
          `No products were found for your query${originalQuery ? ` "${originalQuery}"` : ''}.`,
          ``,
          `**Suggestions:**`,
          `- Try broader search terms`,
          `- Remove price constraints`,
          `- Check if the product category is available on the searched marketplaces`,
          ``,
          `**Errors encountered:**`,
          errors.length ? errors.map((e) => `- ${e}`).join('\n') : '- None',
        ].join('\n'),
        topProducts: [],
        sourceSummary,
        errors,
      };
    }

    const top5 = rankedProducts.slice(0, 5);
    const agent = mastra?.getAgent('decisionAgent');

    if (!agent) {
      // Fallback: generate recommendation without LLM
      const top = top5[0];
      const recommendation = [
        `# 🏆 Top Recommendation`,
        ``,
        `**${top.title}** — ${top.marketplace}`,
        top.price != null ? `💰 Price: $${top.price.toFixed(2)}` : '',
        top.rating != null
          ? `⭐ Rating: ${top.rating}/5${top.reviewCount != null ? ` (${top.reviewCount.toLocaleString()} reviews)` : ''}`
          : '',
        `🔗 ${top.url}`,
        ``,
        `---`,
        ``,
        `## 📊 Comparison Summary`,
        ``,
        `| Rank | Product | Marketplace | Price | Rating | Score |`,
        `|------|---------|-------------|-------|--------|-------|`,
        ...top5.map(
          (p) =>
            `| ${p.rank} | ${p.title.slice(0, 40)}... | ${p.marketplace} | ${p.price != null ? `$${p.price.toFixed(2)}` : 'N/A'} | ${p.rating ?? 'N/A'} | ${p.score.toFixed(1)} |`,
        ),
        ``,
        `---`,
        ``,
        `**Summary:** ${summary}`,
        bestValue ? `\n💎 **Best Value:** ${bestValue}` : '',
        bestRated ? `\n⭐ **Best Rated:** ${bestRated}` : '',
        cheapest ? `\n💸 **Cheapest:** ${cheapest}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      return { recommendation, topProducts: top5, sourceSummary, errors };
    }

    const prompt = `Here is the ranked product data for the query "${originalQuery ?? 'product search'}".
Ranking priority: ${rankingPriority ?? 'balanced'}

Ranked products (top ${top5.length}):
${JSON.stringify(top5, null, 2)}

Comparison summary: ${summary}
Best value: ${bestValue ?? 'N/A'}
Best rated: ${bestRated ?? 'N/A'}
Cheapest: ${cheapest ?? 'N/A'}

Source summary: ${JSON.stringify(sourceSummary)}

Please generate a comprehensive recommendation following your output format.`;

    const response = await agent.generate([{ role: 'user', content: prompt }], {});

    return {
      recommendation: response.text,
      topProducts: top5,
      sourceSummary,
      errors,
    };
  },
});

// ─── Workflow assembly ─────────────────────────────────────────────────────────

export const productSearchWorkflow = createWorkflow({
  id: 'product-search-workflow',
  inputSchema: z.object({
    query: z.string().describe('Natural language product search query'),
  }),
  outputSchema: z.object({
    recommendation: z.string(),
    topProducts: z.array(rankedProductSchema),
    sourceSummary: z.record(z.string(), z.object({ count: z.number(), method: z.string() })),
    errors: z.array(z.string()),
  }),
})
  .then(parsePlanStep)
  .map({
    normalisedQuery: { step: parsePlanStep, path: 'normalisedQuery' },
    marketplaces: { step: parsePlanStep, path: 'marketplaces' },
    priceMin: { step: parsePlanStep, path: 'priceMin' },
    priceMax: { step: parsePlanStep, path: 'priceMax' },
    brandPreference: { step: parsePlanStep, path: 'brandPreference' },
    requiredFeatures: { step: parsePlanStep, path: 'requiredFeatures' },
    excludedKeywords: { step: parsePlanStep, path: 'excludedKeywords' },
    maxResultsPerMarketplace: { step: parsePlanStep, path: 'maxResultsPerMarketplace' },
    rankingPriority: { step: parsePlanStep, path: 'rankingPriority' },
    reasoning: { step: parsePlanStep, path: 'reasoning' },
    originalQuery: { step: parsePlanStep, path: 'originalQuery' },
  })
  .then(crawlMarketplacesStep)
  .map({
    products: { step: crawlMarketplacesStep, path: 'products' },
    sourceSummary: { step: crawlMarketplacesStep, path: 'sourceSummary' },
    errors: { step: crawlMarketplacesStep, path: 'errors' },
    rankingPriority: { step: parsePlanStep, path: 'rankingPriority' },
  })
  .then(rankProductsStep)
  .map({
    rankedProducts: { step: rankProductsStep, path: 'rankedProducts' },
    summary: { step: rankProductsStep, path: 'summary' },
    bestValue: { step: rankProductsStep, path: 'bestValue' },
    bestRated: { step: rankProductsStep, path: 'bestRated' },
    cheapest: { step: rankProductsStep, path: 'cheapest' },
    sourceSummary: { step: rankProductsStep, path: 'sourceSummary' },
    errors: { step: rankProductsStep, path: 'errors' },
    originalQuery: { step: parsePlanStep, path: 'originalQuery' },
    rankingPriority: { step: parsePlanStep, path: 'rankingPriority' },
  })
  .then(generateRecommendationStep);

productSearchWorkflow.commit();

export { parsePlanStep, crawlMarketplacesStep, rankProductsStep, generateRecommendationStep };
