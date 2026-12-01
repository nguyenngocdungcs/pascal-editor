import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerCreateProjectTool } from './create-project'
import { registerListProjectsTool } from './list-projects'
import { registerOpenProjectTool } from './open-project'
import { registerSetLotTool } from './set-lot'

export { type CreateProjectInput, handleCreateProject } from './create-project'
export { handleListProjects, type ListProjectsInput } from './list-projects'
export { handleOpenProject, type OpenProjectInput } from './open-project'
export { handleSetLot, type SetLotInput } from './set-lot'

export function registerProjectLotTools(server: McpServer, operations: SceneOperations): void {
  registerCreateProjectTool(server, operations)
  registerListProjectsTool(server, operations)
  registerOpenProjectTool(server, operations)
  registerSetLotTool(server, operations)
}
