import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type RegisteredTool,
} from '@modelcontextprotocol/server'
import { createSceneOperations, type SceneBridge, type SceneOperations } from '@pascal-app/mcp'
import type { SceneStore } from '@pascal-app/mcp/storage'
import { registerCrossFloorTools } from './tools/cross-floor'
import { registerExteriorTools } from './tools/exterior'
import { registerFloorTools } from './tools/floors'
import { registerItemTools } from './tools/items'
import { registerOpeningTools } from './tools/openings'
import { registerProjectLotTools } from './tools/project-lot'
import { registerReadCheckTools } from './tools/read-check'
import { registerRoomTools } from './tools/rooms'

export const VERSION = '0.1.0'

export type CreateAiArchitectMcpServerOptions = {
  bridge: SceneBridge
  store?: SceneStore
  operations?: SceneOperations
  name?: string
  version?: string
}

export function createAiArchitectMcpServer(options: CreateAiArchitectMcpServerOptions): McpServer {
  const server = new McpServer(
    {
      name: options.name ?? 'ai-architect-mcp',
      version: options.version ?? VERSION,
    },
    {
      instructions:
        'AI Architect designs residential buildings using plain names and cardinal directions (north, south, east, west). Start with create_project or open_project, then set_lot.',
    },
  )

  formatInvalidInputError(server)

  const operations =
    options.operations ?? createSceneOperations({ bridge: options.bridge, store: options.store })

  installSceneScope(server, operations)
  registerProjectLotTools(server, operations)
  registerFloorTools(server, operations)
  registerRoomTools(server, operations)
  registerOpeningTools(server, operations)
  registerCrossFloorTools(server, operations)
  registerItemTools(server, operations)
  registerExteriorTools(server, operations)
  registerReadCheckTools(server, operations)

  return server
}

/**
 * Convert MCP SDK schema validation errors into the standard 3-part error format:
 * `{ code: "invalid_input", message, fix }`.
 */
function formatInvalidInputError(server: McpServer): void {
  const sdk = server as unknown as {
    validateToolInput?: (tool: unknown, args: unknown, name: string) => Promise<unknown>
  }
  if (typeof sdk.validateToolInput !== 'function') return
  const validate = sdk.validateToolInput.bind(server)
  sdk.validateToolInput = async (tool, args, name) => {
    try {
      return await validate(tool, args, name)
    } catch (error) {
      if (!(error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams)) {
        throw error
      }
      throw new Error(
        JSON.stringify({
          code: 'invalid_input',
          message: error.message,
          fix: `Check the input parameters for "${name}" and send valid types.`,
        }),
      )
    }
  }
}

type RuntimeToolCallback = (...args: unknown[]) => unknown

function installSceneScope(server: McpServer, operations: SceneOperations): void {
  const runInScene = operations.runInScene?.bind(operations)
  if (!runInScene) return
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: RuntimeToolCallback,
  ) => RegisteredTool
  server.registerTool = ((name: string, config: unknown, callback: RuntimeToolCallback) =>
    registerTool(name, config, (...args: unknown[]) =>
      runInScene(() => Reflect.apply(callback, undefined, args)),
    )) as McpServer['registerTool']
}
