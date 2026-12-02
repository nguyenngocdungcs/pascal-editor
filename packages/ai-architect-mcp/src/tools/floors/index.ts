import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerAddFloorTool } from './add-floor'
import { registerListFloorsTool } from './list-floors'
import { registerRemoveFloorTool } from './remove-floor'
import { registerUpdateFloorTool } from './update-floor'

export { type AddFloorInput, handleAddFloor } from './add-floor'
export { handleListFloors } from './list-floors'
export { handleRemoveFloor, type RemoveFloorInput } from './remove-floor'
export { handleUpdateFloor, type UpdateFloorInput } from './update-floor'

export function registerFloorTools(server: McpServer, operations: SceneOperations): void {
  registerAddFloorTool(server, operations)
  registerUpdateFloorTool(server, operations)
  registerRemoveFloorTool(server, operations)
  registerListFloorsTool(server, operations)
}
