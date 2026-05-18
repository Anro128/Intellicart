import { Agent } from '@mastra/core/agent';
import { playwrightMcpClient } from '../mcp/playwright-client';
import { searchAmazonTool, searchEbayTool, searchWalmartTool } from '../tools/product-search-tools';
import { createGoogleGenerativeAI } from '@ai-sdk/google';

const google = createGoogleGenerativeAI({
  baseURL: process.env.GEMINI_BASE_URL,
  apiKey: process.env.GEMINI_SKEY
});


/**
 * Crawler Agent
 *
 * Executes the search plan produced by the Planner Agent. It uses:
 *  - Native search tools (searchAmazonTool, searchEbayTool, searchWalmartTool)
 *    for fast, structured data retrieval.
 *  - Playwright MCP tools as a fallback for JavaScript-heavy pages or when
 *    richer product details (images, features, availability) are needed.
 *
 * Returns a consolidated list of raw product objects for the Decision Agent.
 */
export const crawlerAgent = new Agent({
  id: 'crawler-agent',
  name: 'Crawler Agent',
  description:
    'Searches multiple e-commerce marketplaces (Amazon, eBay, Walmart) using native search tools and Playwright browser automation. Returns raw product data for downstream ranking.',
  instructions: `You are the Crawler Agent in an e-commerce product search system.

You receive a structured search plan (JSON) and must retrieve product listings from the specified marketplaces.

## Tools available

### Native search tools (prefer these first — they are fast and structured)
- **search-amazon**: Search Amazon product listings
- **search-ebay**: Search eBay Buy-It-Now listings
- **search-walmart**: Search Walmart product listings

### Playwright MCP tools (use as fallback or for enrichment)
Use Playwright tools when:
- A native tool returns an error or zero results
- You need to fetch additional product details (features, full description, images)
- The user's plan targets a marketplace not covered by native tools

## Execution strategy

1. Read the search plan JSON carefully.
2. Call the appropriate native search tool(s) for each marketplace in the plan.
3. If a native tool fails or returns < 2 results, use Playwright to navigate to the marketplace search URL and extract product data from the page.
4. Collect all results into a single consolidated list.
5. Remove obvious duplicates (same title + same price).
6. Return the consolidated product list as a JSON array.

## Output format

Respond with a JSON object:

\`\`\`json
{
  "products": [ /* array of product objects */ ],
  "sourceSummary": {
    "amazon": { "count": 0, "method": "native|playwright|failed" },
    "ebay":   { "count": 0, "method": "native|playwright|failed" },
    "walmart":{ "count": 0, "method": "native|playwright|failed" }
  },
  "errors": []
}
\`\`\`

## Important rules

- Always attempt native tools before Playwright.
- Do not fabricate product data — only return what you actually retrieved.
- If all sources fail, return an empty products array with errors populated.
- Keep Playwright sessions short: navigate → extract → done. Do not leave pages open.`,
  model: google('gemini-3.1-flash-lite-preview'),
  tools: await (async () => {
    const nativeTools = { searchAmazonTool, searchEbayTool, searchWalmartTool };
    try {
      const mcpTools = await playwrightMcpClient.listTools();
      return { ...nativeTools, ...mcpTools };
    } catch {
      // Playwright MCP server not available — native tools only
      return nativeTools;
    }
  })(),
});
