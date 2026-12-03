import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { registerCheckDesignTool } from './check-design'
import { registerViewPlanTool } from './view-plan'

export { type CheckDesignInput, handleCheckDesign } from './check-design'
export {
  checkDesignGeometry,
  countNewWarnings,
  type GeometryWarning,
  type GeometryWarningCode,
} from './geometry-check'
export { handleViewPlan, type ViewPlanInput } from './view-plan'

export function registerReadCheckTools(server: McpServer, operations: SceneOperations): void {
  registerViewPlanTool(server, operations)
  registerCheckDesignTool(server, operations)
}
