import type { McpServer } from '@modelcontextprotocol/server'
import type { SiteNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { applyLotDimensions, getSiteNode, saveDraft } from '../../helpers/scene'
import {
  DEFAULT_EXTERIOR_WALL_THICKNESS_M,
  formatNumber,
  formatWarningsLine,
  isValidLotDimension,
  LOT_MAX_M,
  LOT_MIN_M,
} from '../../helpers/units'
import { computeLotBounds } from '../rooms/bss'

export type SetLotInput = {
  width: number
  depth: number
}

export async function handleSetLot(
  operations: SceneOperations,
  input: SetLotInput,
): Promise<ToolResult> {
  const active = operations.getActiveScene()
  if (!active) {
    return toolError(
      'no_active_project',
      'No project is currently open.',
      'Call create_project or open_project first.',
    )
  }

  if (!isValidLotDimension(input.width) || !isValidLotDimension(input.depth)) {
    return toolError(
      'invalid_lot_size',
      `Lot dimensions (${input.width} x ${input.depth} m) are out of range.`,
      `Pass width and depth between ${formatNumber(LOT_MIN_M)} and ${formatNumber(LOT_MAX_M)} m.`,
    )
  }

  // Snapshot current lot fields so we can roll back if draft persistence fails.
  const previousSite = getSiteNode(operations)
  const previousLotSnapshot = previousSite
    ? {
        id: previousSite.id,
        polygon: previousSite.polygon
          ? {
              type: previousSite.polygon.type,
              points: previousSite.polygon.points.map(([x, z]) => [x, z] as [number, number]),
            }
          : undefined,
        frontEdge: previousSite.frontEdge,
        northRotation: previousSite.northRotation,
      }
    : null

  const { width, depth, area, warningCount } = applyLotDimensions(
    operations,
    input.width,
    input.depth,
  )

  try {
    await saveDraft(operations, 'set_lot')
  } catch {
    if (previousLotSnapshot) {
      operations.updateNode(previousLotSnapshot.id, {
        polygon: previousLotSnapshot.polygon,
        frontEdge: previousLotSnapshot.frontEdge,
        northRotation: previousLotSnapshot.northRotation,
      } as Partial<SiteNode>)
    }
    return toolError(
      'storage_unavailable',
      'Could not save the updated lot to storage. Previous lot dimensions were restored.',
      'Check the server storage connection and call set_lot again.',
    )
  }

  const usableInteriorWidth = Number((width - DEFAULT_EXTERIOR_WALL_THICKNESS_M).toFixed(2))
  const lotBounds = computeLotBounds(width, depth)
  const usableW = Number((lotBounds.innerMaxX - lotBounds.innerMinX).toFixed(2))
  const usableD = Number((lotBounds.innerMaxZ - lotBounds.innerMinZ).toFixed(2))

  return toolSuccess(
    [
      `Set lot to ${formatNumber(width)} x ${formatNumber(depth)} m (${formatNumber(area)} m²).`,
      'Front edge: lot south edge. Defaults applied: frontEdge = south, northRotation = 0.',
      `Usable interior width (with ${formatNumber(DEFAULT_EXTERIOR_WALL_THICKNESS_M)} m exterior walls): ${formatNumber(usableInteriorWidth)} m.`,
      `Usable interior footprint: ${formatNumber(usableW)} x ${formatNumber(usableD)} m (0.1 m perimeter wall inset on each side).`,
      formatWarningsLine(warningCount),
    ].join('\n'),
  )
}

export function registerSetLotTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'set_lot',
    {
      title: 'Set lot',
      description:
        'Set or resize the rectangular lot of the active project. Width runs east-west, depth runs north-south, centered at origin with the front edge on the south.',
      inputSchema: z.object({
        width: z.number().describe('Lot width (frontage, east-west) in meters (2.0-200.0).'),
        depth: z.number().describe('Lot depth (north-south) in meters (2.0-200.0).'),
      }),
    },
    async (args) => handleSetLot(operations, args),
  )
}
