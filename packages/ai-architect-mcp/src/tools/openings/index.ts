import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerCreateOpeningTool } from './create-opening'
import { registerListOpeningsTool } from './list-openings'
import { registerRemoveOpeningTool } from './remove-opening'
import { registerUpdateOpeningTool } from './update-opening'

export { type CreateOpeningInput, handleCreateOpening } from './create-opening'
export { handleListOpenings, type ListOpeningsInput } from './list-openings'
export { handleRemoveOpening, type RemoveOpeningInput } from './remove-opening'
export { handleUpdateOpening, type UpdateOpeningInput } from './update-opening'

export function registerOpeningTools(server: McpServer, operations: SceneOperations): void {
  registerCreateOpeningTool(server, operations)
  registerUpdateOpeningTool(server, operations)
  registerRemoveOpeningTool(server, operations)
  registerListOpeningsTool(server, operations)
}
