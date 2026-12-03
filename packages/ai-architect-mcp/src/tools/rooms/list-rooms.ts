import type { McpServer } from '@modelcontextprotocol/server'
import type { LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolSuccess } from '../../helpers/errors'
import { formatNumber } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorDisplayName,
  getOrderedFloors,
  isAiArchitectRoofFloor,
  noActiveProjectError,
  resolveFloorTarget,
  unknownFloorError,
} from '../floors/helpers'
import {
  computeRoomMetrics,
  getAllProjectRooms,
  readLotBoundsForRooms,
  reconcileRoomBss,
  sortRoomsSpatial,
} from './helpers'

export type ListRoomsInput = {
  floor?: FloorTarget
}

function formatFloorHeading(floor: LevelNode): string {
  const displayName = getFloorDisplayName(floor)
  if (isAiArchitectRoofFloor(floor)) {
    return `Roof ("${displayName}"):`
  }
  return `Floor ${floor.level} ("${displayName}"):`
}

export async function handleListRooms(
  operations: SceneOperations,
  input: ListRoomsInput = {},
): Promise<ToolResult> {
  const active = operations.getActiveScene()
  if (!active) {
    return noActiveProjectError()
  }

  const orderedFloors = getOrderedFloors(operations)
  let targetFloors = orderedFloors
  if (input.floor !== undefined) {
    const resolved = resolveFloorTarget(orderedFloors, input.floor)
    if (!resolved) {
      return unknownFloorError(orderedFloors, input.floor)
    }
    targetFloors = [resolved]
  }

  const allRooms = getAllProjectRooms(operations)
  const roomsById = new Map(allRooms.map((r) => [r.id, r]))
  const lotBounds = readLotBoundsForRooms(operations)

  const sections: string[] = []
  let totalRooms = 0

  for (const floor of targetFloors) {
    const floorRooms = sortRoomsSpatial(allRooms.filter((r) => r.parentId === floor.id))
    if (floorRooms.length === 0) continue
    totalRooms += floorRooms.length

    const lines = [formatFloorHeading(floor)]
    for (const room of floorRooms) {
      const { width, depth, area } = computeRoomMetrics(room)
      const bss = reconcileRoomBss(room, floor, orderedFloors, allRooms, lotBounds, roomsById)
      lines.push(
        `- "${room.name}": ${formatNumber(width)} x ${formatNumber(depth)} m (${formatNumber(area)} m²)`,
      )
      lines.push(`  bss: ${JSON.stringify(bss)}`)
    }
    sections.push(lines.join('\n'))
  }

  if (totalRooms === 0) {
    return toolSuccess('No rooms found. Call create_room to add one.')
  }

  const noun = totalRooms === 1 ? 'room' : 'rooms'
  return toolSuccess(`${totalRooms} ${noun} in "${active.name}":\n\n${sections.join('\n\n')}`)
}

export function registerListRoomsTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'list_rooms',
    {
      title: 'List rooms',
      description:
        'List rooms in the active project (or on a specific floor) ordered bottom-to-top, south-to-north, and west-to-east, with dimensions, area, and current BSS.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional floor index (0, 1, ...) or "roof" to filter by.'),
      }),
    },
    async (args) => handleListRooms(operations, args),
  )
}
