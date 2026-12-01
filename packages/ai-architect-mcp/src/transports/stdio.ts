import type { McpServer } from '@modelcontextprotocol/server'
import {
  type ServeStdioOptions,
  type StdioServerHandle,
  serveStdio,
} from '@modelcontextprotocol/server/stdio'

/**
 * Connect AI Architect MCP server over stdio.
 * All operator logs must go to stderr so JSON-RPC stdout is never corrupted.
 */
export function connectStdio(
  createServer: () => McpServer,
  options: Pick<ServeStdioOptions, 'transport' | 'onerror'> = {},
): StdioServerHandle {
  return serveStdio(createServer, {
    onerror: (error) => console.error('[ai-architect-mcp] stdio transport error:', error),
    ...options,
  })
}
