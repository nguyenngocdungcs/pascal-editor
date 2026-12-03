import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerCreateRoomTool } from './create-room'
import { registerListRoomsTool } from './list-rooms'
import { registerRemoveRoomTool } from './remove-room'
import { registerUpdateRoomTool } from './update-room'

export { type BssObject, BssSchema } from './bss'
export { type CreateRoomInput, handleCreateRoom } from './create-room'
export { handleListRooms, type ListRoomsInput } from './list-rooms'
export { handleRemoveRoom, type RemoveRoomInput } from './remove-room'
export { handleUpdateRoom, type UpdateRoomInput } from './update-room'

export function registerRoomTools(server: McpServer, operations: SceneOperations): void {
  registerCreateRoomTool(server, operations)
  registerUpdateRoomTool(server, operations)
  registerRemoveRoomTool(server, operations)
  registerListRoomsTool(server, operations)
}
