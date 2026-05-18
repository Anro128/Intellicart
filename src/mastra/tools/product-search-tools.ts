import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

// ─── Shared schemas ────────────────────────────────────────────────────────────

export const productSchema = z.object({
  title: z.string().describe('Product name / title'),
  price: z.number().nullable().describe('Price in USD; null if unavailable'),
  originalPrice: z.number().nullable().describe('Original / list price before discount'),
  rating: z.number().nullable().describe('Average star rating (0–5)'),
  reviewCount: z.number().nullable().describe('Number of customer reviews'),
  url: z.string().describe('Direct product URL'),
  imageUrl: z.string().nullable().describe('Product image URL'),
  marketplace: z.string().describe('Source marketplace name'),
  availability: z.string().nullable().describe('Stock / availability status'),
  features: z.array(z.string()).describe('Key product features or bullet points'),
  brand: z.string().nullable().describe('Brand or manufacturer'),
  asin: z.string().nullable().describe('Amazon ASIN or equivalent marketplace ID'),
});

export type Product = z.infer<typeof productSchema>;

export const searchQuerySchema = z.object({
  query: z.string().describe('Natural language product search query'),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(5)
    .describe('Maximum number of results to return per marketplace'),
  priceMin: z.number().nullable().optional().describe('Minimum price filter in USD'),
  priceMax: z.number().nullable().optional().describe('Maximum price filter in USD'),
  marketplace: z
    .enum(['amazon', 'ebay', 'walmart', 'all'])
    .default('all')
    .describe('Which marketplace(s) to search'),
});

// ─── Parse helpers ─────────────────────────────────────────────────────────────

function parsePrice(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.replace(/,/g, '').match(/[\d.]+/);
  return match ? parseFloat(match[0]) : null;
}

function parseRating(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.match(/[\d.]+/);
  return match ? parseFloat(match[0]) : null;
}

function parseReviewCount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.replace(/,/g, '').match(/\d+/);
  return match ? parseInt(match[0], 10) : null;
}

// ─── Standalone search functions (used by both tools and workflow steps) ───────

export interface SearchInput {
  query: string;
  maxResults?: number;
  priceMin?: number | null;
  priceMax?: number | null;
}

export interface SearchOutput {
  products: Product[];
  totalFound: number;
  searchUrl: string;
  error: string | null;
}

export async function searchAmazon(input: SearchInput): Promise<SearchOutput> {
  const { query, maxResults = 5, priceMin, priceMax } = input;
  try {
    const params = new URLSearchParams({ k: query, ref: 'nb_sb_noss' });
    if (priceMin != null) params.set('low-price', String(Math.floor(priceMin)));
    if (priceMax != null) params.set('high-price', String(Math.ceil(priceMax)));

    const searchUrl = `https://www.amazon.com/s?${params.toString()}`;

    const response = await fetch(
      `https://api.allorigins.win/get?url=${encodeURIComponent(searchUrl)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
    );

    if (!response.ok) {
      return { products: [], totalFound: 0, searchUrl, error: `HTTP ${response.status}` };
    }

    const json = (await response.json()) as { contents: string };
    const html = json.contents;

    const products: Product[] = [];
    const cardRegex =
      /data-asin="([^"]+)"[\s\S]*?<span[^>]*class="[^"]*a-size-medium[^"]*"[^>]*>([\s\S]*?)<\/span>[\s\S]*?<span[^>]*class="[^"]*a-price-whole[^"]*"[^>]*>([\d,]+)<\/span>[\s\S]*?<span[^>]*class="[^"]*a-icon-alt[^"]*"[^>]*>([^<]+)<\/span>[\s\S]*?<span[^>]*class="[^"]*a-size-base[^"]*s-underline-text[^"]*"[^>]*>([^<]+)<\/span>/g;

    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    while ((match = cardRegex.exec(html)) !== null && products.length < maxResults) {
      const [, asin, rawTitle, rawPrice, rawRating, rawReviews] = match;
      if (seen.has(asin) || !asin || asin === '') continue;
      seen.add(asin);

      const title = rawTitle.replace(/<[^>]+>/g, '').trim();
      if (!title) continue;

      products.push({
        title,
        price: parsePrice(rawPrice),
        originalPrice: null,
        rating: parseRating(rawRating),
        reviewCount: parseReviewCount(rawReviews),
        url: `https://www.amazon.com/dp/${asin}`,
        imageUrl: null,
        marketplace: 'Amazon',
        availability: 'In Stock',
        features: [],
        brand: null,
        asin,
      });
    }

    // Fallback: simpler title-only extraction
    if (products.length === 0) {
      const titleRegex = /data-asin="([A-Z0-9]{10})"[\s\S]{0,2000}?<h2[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/g;
      while ((match = titleRegex.exec(html)) !== null && products.length < maxResults) {
        const [, asin, rawTitle] = match;
        if (seen.has(asin) || !asin) continue;
        seen.add(asin);
        const title = rawTitle.replace(/<[^>]+>/g, '').trim();
        if (title.length < 5) continue;
        products.push({
          title,
          price: null,
          originalPrice: null,
          rating: null,
          reviewCount: null,
          url: `https://www.amazon.com/dp/${asin}`,
          imageUrl: null,
          marketplace: 'Amazon',
          availability: null,
          features: [],
          brand: null,
          asin,
        });
      }
    }

    return { products, totalFound: products.length, searchUrl, error: null };
  } catch (err) {
    return {
      products: [],
      totalFound: 0,
      searchUrl: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function searchEbay(input: SearchInput): Promise<SearchOutput> {
  const { query, maxResults = 5, priceMin, priceMax } = input;
  try {
    const params = new URLSearchParams({
      _nkw: query,
      _sacat: '0',
      LH_BIN: '1',
      _sop: '12',
      _ipg: String(Math.min(maxResults * 2, 25)),
    });
    if (priceMin != null) params.set('_udlo', String(priceMin));
    if (priceMax != null) params.set('_udhi', String(priceMax));

    const searchUrl = `https://www.ebay.com/sch/i.html?${params.toString()}`;

    const response = await fetch(
      `https://api.allorigins.win/get?url=${encodeURIComponent(searchUrl)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
    );

    if (!response.ok) {
      return { products: [], totalFound: 0, searchUrl, error: `HTTP ${response.status}` };
    }

    const json = (await response.json()) as { contents: string };
    const html = json.contents;

    const products: Product[] = [];
    const itemRegex = /<li[^>]*class="[^"]*s-item[^"]*"[^>]*>([\s\S]*?)<\/li>/g;
    const titleRegex = /<span[^>]*role="heading"[^>]*>([\s\S]*?)<\/span>/;
    const priceRegex = /<span[^>]*class="[^"]*s-item__price[^"]*"[^>]*>([\s\S]*?)<\/span>/;
    const linkRegex = /href="(https:\/\/www\.ebay\.com\/itm\/[^"]+)"/;
    const imgRegex = /<img[^>]*src="(https:\/\/i\.ebayimg\.com[^"]+)"/;

    let cardMatch: RegExpExecArray | null;
    while ((cardMatch = itemRegex.exec(html)) !== null && products.length < maxResults) {
      const card = cardMatch[1];
      const titleMatch = titleRegex.exec(card);
      const priceMatch = priceRegex.exec(card);
      const linkMatch = linkRegex.exec(card);
      const imgMatch = imgRegex.exec(card);

      if (!titleMatch || !linkMatch) continue;
      const title = titleMatch[1].replace(/<[^>]+>/g, '').trim();
      if (!title || title.toLowerCase().includes('shop on ebay')) continue;

      const rawPrice = priceMatch ? priceMatch[1].replace(/<[^>]+>/g, '').trim() : null;
      const price = parsePrice(rawPrice);

      if (priceMin != null && price != null && price < priceMin) continue;
      if (priceMax != null && price != null && price > priceMax) continue;

      products.push({
        title,
        price,
        originalPrice: null,
        rating: null,
        reviewCount: null,
        url: linkMatch[1].split('?')[0],
        imageUrl: imgMatch ? imgMatch[1] : null,
        marketplace: 'eBay',
        availability: 'Available',
        features: [],
        brand: null,
        asin: null,
      });
    }

    return { products, totalFound: products.length, searchUrl, error: null };
  } catch (err) {
    return {
      products: [],
      totalFound: 0,
      searchUrl: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function searchWalmart(input: SearchInput): Promise<SearchOutput> {
  const { query, maxResults = 5, priceMin, priceMax } = input;
  try {
    const params = new URLSearchParams({ q: query, sort: 'best_match' });
    if (priceMin != null) params.set('min_price', String(priceMin));
    if (priceMax != null) params.set('max_price', String(priceMax));

    const searchUrl = `https://www.walmart.com/search?${params.toString()}`;

    const response = await fetch(
      `https://api.allorigins.win/get?url=${encodeURIComponent(searchUrl)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
    );

    if (!response.ok) {
      return { products: [], totalFound: 0, searchUrl, error: `HTTP ${response.status}` };
    }

    const json = (await response.json()) as { contents: string };
    const html = json.contents;

    const products: Product[] = [];

    const nextDataMatch = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    if (nextDataMatch) {
      try {
        const nextData = JSON.parse(nextDataMatch[1]) as Record<string, unknown>;
        const items: unknown[] =
          (
            (nextData as { props?: { pageProps?: { initialData?: { searchResult?: { itemStacks?: { items?: unknown[] }[] } } } } })
              .props?.pageProps?.initialData?.searchResult?.itemStacks?.[0]?.items
          ) ?? [];

        for (const item of items) {
          if (products.length >= maxResults) break;
          const i = item as Record<string, unknown>;
          const price = typeof i.price === 'number' ? i.price : parsePrice(String(i.price ?? ''));
          if (priceMin != null && price != null && price < priceMin) continue;
          if (priceMax != null && price != null && price > priceMax) continue;

          products.push({
            title: String(i.name ?? i.title ?? ''),
            price,
            originalPrice: typeof i.wasPrice === 'number' ? i.wasPrice : null,
            rating: typeof i.averageRating === 'number' ? i.averageRating : null,
            reviewCount: typeof i.numberOfReviews === 'number' ? i.numberOfReviews : null,
            url: `https://www.walmart.com${i.canonicalUrl ?? `/ip/${i.usItemId}`}`,
            imageUrl:
              typeof i.imageInfo === 'object' && i.imageInfo !== null
                ? String((i.imageInfo as Record<string, unknown>).thumbnailUrl ?? '')
                : null,
            marketplace: 'Walmart',
            availability: String(i.availabilityStatusDisplayValue ?? 'In Stock'),
            features: [],
            brand: typeof i.brand === 'string' ? i.brand : null,
            asin: String(i.usItemId ?? ''),
          });
        }
      } catch {
        // JSON parse failed — fall through to regex fallback
      }
    }

    if (products.length === 0) {
      const titleRegex = /<span[^>]*class="[^"]*w_V_DM[^"]*"[^>]*>([\s\S]*?)<\/span>/g;
      let m: RegExpExecArray | null;
      while ((m = titleRegex.exec(html)) !== null && products.length < maxResults) {
        const title = m[1].replace(/<[^>]+>/g, '').trim();
        if (!title) continue;
        products.push({
          title,
          price: null,
          originalPrice: null,
          rating: null,
          reviewCount: null,
          url: searchUrl,
          imageUrl: null,
          marketplace: 'Walmart',
          availability: null,
          features: [],
          brand: null,
          asin: null,
        });
      }
    }

    return { products, totalFound: products.length, searchUrl, error: null };
  } catch (err) {
    return {
      products: [],
      totalFound: 0,
      searchUrl: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface CompareInput {
  products: Product[];
  criteria?: {
    priceWeight?: number;
    ratingWeight?: number;
    reviewCountWeight?: number;
    availabilityWeight?: number;
  };
}

export interface RankedProduct extends Product {
  score: number;
  rank: number;
  valueScore: number;
  priceScore: number;
  qualityScore: number;
}

export interface CompareOutput {
  rankedProducts: RankedProduct[];
  summary: string;
  bestValue: string | null;
  bestRated: string | null;
  cheapest: string | null;
}

export function compareProducts(input: CompareInput): CompareOutput {
  const { products, criteria } = input;
  const weights = {
    priceWeight: criteria?.priceWeight ?? 0.35,
    ratingWeight: criteria?.ratingWeight ?? 0.35,
    reviewCountWeight: criteria?.reviewCountWeight ?? 0.2,
    availabilityWeight: criteria?.availabilityWeight ?? 0.1,
  };

  const prices = products.map((p) => p.price).filter((p): p is number => p != null);
  const ratings = products.map((p) => p.rating).filter((r): r is number => r != null);
  const reviews = products.map((p) => p.reviewCount).filter((r): r is number => r != null);

  const minPrice = prices.length ? Math.min(...prices) : 0;
  const maxPrice = prices.length ? Math.max(...prices) : 1;
  const maxRating = ratings.length ? Math.max(...ratings) : 5;
  const maxReviews = reviews.length ? Math.max(...reviews) : 1;

  const scored: RankedProduct[] = products.map((p) => {
    const priceScore =
      p.price != null && maxPrice !== minPrice
        ? ((maxPrice - p.price) / (maxPrice - minPrice)) * 100
        : p.price != null
        ? 50
        : 0;

    const ratingScore = p.rating != null ? (p.rating / maxRating) * 100 : 0;
    const reviewScore = p.reviewCount != null ? Math.min((p.reviewCount / maxReviews) * 100, 100) : 0;
    const qualityScore = ratingScore * 0.6 + reviewScore * 0.4;

    const availScore =
      p.availability?.toLowerCase().includes('in stock') ||
      p.availability?.toLowerCase().includes('available')
        ? 100
        : p.availability
        ? 50
        : 0;

    const valueScore =
      p.price != null && p.price > 0 && p.rating != null
        ? Math.min(((p.rating / p.price) * 20) * 100, 100)
        : 0;

    const score =
      priceScore * weights.priceWeight +
      qualityScore * weights.ratingWeight +
      reviewScore * weights.reviewCountWeight +
      availScore * weights.availabilityWeight;

    return { ...p, score, rank: 0, valueScore, priceScore, qualityScore };
  });

  scored.sort((a, b) => b.score - a.score);
  scored.forEach((p, i) => { p.rank = i + 1; });

  const bestValue = scored.reduce((best, p) => (p.valueScore > best.valueScore ? p : best), scored[0]);
  const bestRated = [...scored].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0];
  const cheapest = prices.length
    ? scored.reduce((c, p) => (p.price != null && (c.price == null || p.price < c.price) ? p : c), scored[0])
    : null;

  const summary =
    `Compared ${products.length} products across ${[...new Set(products.map((p) => p.marketplace))].join(', ')}. ` +
    `Top pick: "${scored[0].title}" (score: ${scored[0].score.toFixed(1)}/100). ` +
    (bestValue ? `Best value: "${bestValue.title}". ` : '') +
    (cheapest?.price != null ? `Cheapest: "${cheapest.title}" at $${cheapest.price.toFixed(2)}.` : '');

  return {
    rankedProducts: scored,
    summary,
    bestValue: bestValue?.title ?? null,
    bestRated: bestRated?.title ?? null,
    cheapest: cheapest?.title ?? null,
  };
}

// ─── Mastra tools (thin wrappers around the standalone functions) ──────────────

export const searchAmazonTool = createTool({
  id: 'search-amazon',
  description:
    'Search Amazon for products matching a query. Returns structured product data including price, rating, reviews, and availability.',
  inputSchema: z.object({
    query: z.string(),
    maxResults: z.number().int().min(1).max(20).default(5),
    priceMin: z.number().nullable().optional(),
    priceMax: z.number().nullable().optional(),
  }),
  outputSchema: z.object({
    products: z.array(productSchema),
    totalFound: z.number(),
    searchUrl: z.string(),
    error: z.string().nullable(),
  }),
  execute: async (inputData) => searchAmazon(inputData),
});

export const searchEbayTool = createTool({
  id: 'search-ebay',
  description:
    'Search eBay for products matching a query. Returns structured product data.',
  inputSchema: z.object({
    query: z.string(),
    maxResults: z.number().int().min(1).max(20).default(5),
    priceMin: z.number().nullable().optional(),
    priceMax: z.number().nullable().optional(),
  }),
  outputSchema: z.object({
    products: z.array(productSchema),
    totalFound: z.number(),
    searchUrl: z.string(),
    error: z.string().nullable(),
  }),
  execute: async (inputData) => searchEbay(inputData),
});

export const searchWalmartTool = createTool({
  id: 'search-walmart',
  description:
    'Search Walmart for products matching a query. Returns structured product data.',
  inputSchema: z.object({
    query: z.string(),
    maxResults: z.number().int().min(1).max(20).default(5),
    priceMin: z.number().nullable().optional(),
    priceMax: z.number().nullable().optional(),
  }),
  outputSchema: z.object({
    products: z.array(productSchema),
    totalFound: z.number(),
    searchUrl: z.string(),
    error: z.string().nullable(),
  }),
  execute: async (inputData) => searchWalmart(inputData),
});

export const compareProductsTool = createTool({
  id: 'compare-products',
  description:
    'Compare a list of products across price, rating, reviews, and value score. Returns a ranked list with scores and a comparison summary.',
  inputSchema: z.object({
    products: z.array(productSchema).min(1).max(50),
    criteria: z
      .object({
        priceWeight: z.number().min(0).max(1).default(0.35),
        ratingWeight: z.number().min(0).max(1).default(0.35),
        reviewCountWeight: z.number().min(0).max(1).default(0.2),
        availabilityWeight: z.number().min(0).max(1).default(0.1),
      })
      .optional(),
  }),
  outputSchema: z.object({
    rankedProducts: z.array(
      productSchema.extend({
        score: z.number(),
        rank: z.number(),
        valueScore: z.number(),
        priceScore: z.number(),
        qualityScore: z.number(),
      }),
    ),
    summary: z.string(),
    bestValue: z.string().nullable(),
    bestRated: z.string().nullable(),
    cheapest: z.string().nullable(),
  }),
  execute: async (inputData) => compareProducts(inputData),
});
