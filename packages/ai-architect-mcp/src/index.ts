export {
  type CreateAiArchitectMcpServerOptions,
  createAiArchitectMcpServer,
  VERSION,
} from './server'
export {
  type CreateProjectInput,
  handleCreateProject,
  handleListProjects,
  handleOpenProject,
  handleSetLot,
  type ListProjectsInput,
  type OpenProjectInput,
  registerProjectLotTools,
  type SetLotInput,
} from './tools/project-lot'
export {
  type CheckDesignInput,
  checkDesignGeometry,
  countNewWarnings,
  type GeometryWarning,
  type GeometryWarningCode,
  handleCheckDesign,
  handleViewPlan,
  registerReadCheckTools,
  type ViewPlanInput,
} from './tools/read-check'
export {
  type BssObject,
  BssSchema,
  type CreateRoomInput,
  handleCreateRoom,
  handleListRooms,
  handleRemoveRoom,
  handleUpdateRoom,
  type ListRoomsInput,
  type RemoveRoomInput,
  registerRoomTools,
  type UpdateRoomInput,
} from './tools/rooms'
export {
  connectHttp,
  type HttpTransportHandle,
  type HttpTransportOptions,
} from './transports/http'
export { connectStdio } from './transports/stdio'
