import { MCPClient } from '@mastra/mcp';

/**
 * MCPClient that connects to the Playwright MCP server for browser automation.
 * The Playwright MCP server provides tools for navigating pages, extracting
 * content, taking screenshots, and executing JavaScript in a real browser.
 */
export const playwrightMcpClient = new MCPClient({
  id: 'playwright-mcp-client',
  servers: {
    playwright: {
      command: 'npx',
      args: ['-y', '@executeautomation/playwright-mcp-server'],
      env: {
        // Headless mode for server environments; set to 'false' for debugging
        PLAYWRIGHT_HEADLESS: process.env.PLAYWRIGHT_HEADLESS ?? 'true',
      },
    },
  },
});
