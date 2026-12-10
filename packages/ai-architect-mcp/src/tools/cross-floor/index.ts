import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerElevatorTools } from './elevators'
import { registerLightWellTools } from './light-wells'
import { registerStairTools } from './stairs'

export {
  type CreateElevatorInput,
  handleCreateElevator,
  handleUpdateElevator,
  type UpdateElevatorInput,
} from './elevators'

export {
  type CreateLightWellInput,
  handleCreateLightWell,
  handleListLightWells,
  handleRemoveLightWell,
  handleUpdateLightWell,
  type ListLightWellsInput,
  type RemoveLightWellInput,
  type UpdateLightWellInput,
} from './light-wells'
export {
  type CreateStairInput,
  handleCreateStair,
  handleListStairs,
  handleRemoveStair,
  handleUpdateStair,
  type ListStairsInput,
  type RemoveStairInput,
  type UpdateStairInput,
} from './stairs'

export function registerCrossFloorTools(server: McpServer, operations: SceneOperations): void {
  registerStairTools(server, operations)
  registerLightWellTools(server, operations)
  registerElevatorTools(server, operations)
}
