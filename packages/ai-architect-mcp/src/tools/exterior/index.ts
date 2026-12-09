import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerFenceTools } from './fences'
import { registerMaterialTools } from './materials'
import { registerRoofTools } from './roofs'

export * from './fence-bss'
export * from './fences'
export * from './helpers'
export * from './materials'
export * from './roof-bss'
export * from './roofs'

export function registerExteriorTools(server: McpServer, operations: SceneOperations): void {
  registerRoofTools(server, operations)
  registerFenceTools(server, operations)
  registerMaterialTools(server, operations)
}
