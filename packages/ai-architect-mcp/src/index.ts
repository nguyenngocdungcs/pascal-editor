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
  connectHttp,
  type HttpTransportHandle,
  type HttpTransportOptions,
} from './transports/http'
export { connectStdio } from './transports/stdio'
