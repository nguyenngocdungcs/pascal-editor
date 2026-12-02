import type { McpServer } from '@modelcontextprotocol/server'
import type { LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { formatNumber, formatWarningsLine } from '../../helpers/units'
import {
  type FloorTarget,
  formatFloorsNowLine,
  getFloorDisplayName,
  getFloorLabel,
  getFloorMetrics,
  getOrderedFloors,
  noActiveProjectError,
  readFloorElevations,
  resolveFloorTarget,
  saveDraftOrRollback,
  unknownFloorError,
  validateAndRoundFloorHeight,
  validateFloorName,
} from './helpers'

export type UpdateFloorInput = {
  floor: FloorTarget
  height?: number
  name?: string
}

export async function handleUpdateFloor(
  operations: SceneOperations,
  input: UpdateFloorInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  if (input.height === undefined && input.name === undefined) {
    return toolError(
      'nothing_to_update',
      'No changes were provided.',
      'Pass at least height or name to update.',
    )
  }

  let roundedHeight: number | undefined
  if (input.height !== undefined) {
    const validatedHeight = validateAndRoundFloorHeight(input.height)
    if (!validatedHeight.ok) return validatedHeight.error
    roundedHeight = validatedHeight.height
  }

  let trimmedName: string | undefined
  if (input.name !== undefined) {
    const validatedName = validateFloorName(input.name)
    if (!validatedName.ok) return validatedName.error
    trimmedName = validatedName.name
  }

  const existingFloors = getOrderedFloors(operations)
  const target = resolveFloorTarget(existingFloors, input.floor)
  if (!target) {
    return unknownFloorError(existingFloors, input.floor)
  }

  const previousGraph = operations.exportSceneGraph()
  const patch: Partial<LevelNode> = {
    ...(roundedHeight !== undefined ? { height: roundedHeight } : {}),
    ...(trimmedName !== undefined ? { name: trimmedName } : {}),
  }
  operations.updateNode(target.id, patch)

  const saveErr = await saveDraftOrRollback(operations, 'update_floor', previousGraph)
  if (saveErr) return saveErr

  const floors = getOrderedFloors(operations)
  const elevations = readFloorElevations(operations)
  const updated = (operations.getNode(target.id) as LevelNode | null) ?? target
  const displayName = getFloorDisplayName(updated)
  const { height, baseElevation } = getFloorMetrics(updated, elevations)

  return toolSuccess(
    [
      `Updated ${getFloorLabel(updated)} ("${displayName}"): height ${formatNumber(height)} m, base elevation ${formatNumber(baseElevation)} m.`,
      formatFloorsNowLine(floors, elevations),
      formatWarningsLine(0),
    ].join('\n'),
  )
}

export function registerUpdateFloorTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'update_floor',
    {
      title: 'Update floor',
      description:
        'Update the height or name of an existing floor (for example, raising floor 0 height for a mezzanine).',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .describe('Target floor: zero-based integer index (0, 1, 2, ...) or "roof".'),
        height: z.number().optional().describe('New floor-to-floor height in meters (2.0-8.0).'),
        name: z.string().optional().describe('New floor name (1-120 characters).'),
      }),
    },
    async (args) => handleUpdateFloor(operations, args),
  )
}
