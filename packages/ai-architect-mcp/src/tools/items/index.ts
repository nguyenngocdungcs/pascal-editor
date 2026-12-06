import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerCreateItemTool } from './create-item'
import { registerListItemsTool } from './list-items'
import { registerRemoveItemTool } from './remove-item'
import { registerSearchItemsTool } from './search-items'
import { registerUpdateItemTool } from './update-item'

export { type CreateItemInput, handleCreateItem } from './create-item'
export { handleListItems, type ListItemsInput } from './list-items'
export { handleRemoveItem, type RemoveItemInput } from './remove-item'
export { handleSearchItems, type SearchItemsInput } from './search-items'
export { handleUpdateItem, type UpdateItemInput } from './update-item'

export function registerItemTools(server: McpServer, operations: SceneOperations): void {
  registerSearchItemsTool(server, operations)
  registerCreateItemTool(server, operations)
  registerUpdateItemTool(server, operations)
  registerRemoveItemTool(server, operations)
  registerListItemsTool(server, operations)
}
