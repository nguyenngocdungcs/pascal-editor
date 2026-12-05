import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolSuccess } from '../../helpers/errors'
import {
  type FloorTarget,
  getOrderedFloors,
  noActiveProjectError,
  resolveFloorTarget,
  unknownFloorError,
} from '../floors/helpers'
import { checkDesignGeometry } from './geometry-check'

export type CheckDesignInput = {
  floor?: FloorTarget
}

export async function handleCheckDesign(
  operations: SceneOperations,
  input: CheckDesignInput = {},
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  if (input.floor !== undefined) {
    const orderedFloors = getOrderedFloors(operations)
    const resolved = resolveFloorTarget(orderedFloors, input.floor)
    if (!resolved) {
      return unknownFloorError(orderedFloors, input.floor)
    }
  }

  const warnings = checkDesignGeometry(operations, { floor: input.floor })
  if (warnings.length === 0) {
    return toolSuccess('Design check passed: 0 warnings.')
  }

  const noun = warnings.length === 1 ? 'warning' : 'warnings'
  const lines = [
    `Design check found ${warnings.length} ${noun}:`,
    ...warnings.map((w, i) => `${i + 1}. [${w.code}] ${w.message}`),
  ]
  return toolSuccess(lines.join('\n'))
}

export function registerCheckDesignTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'check_design',
    {
      title: 'Check design',
      description:
        'Run geometric checks (room overlaps, outside-lot bounds, open wall ends, opening bounds, opening overlaps) on the active project or a single floor and report factual warnings.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional floor index (0, 1, ...) or "roof" to filter checks by.'),
      }),
    },
    async (args) => handleCheckDesign(operations, args),
  )
}
