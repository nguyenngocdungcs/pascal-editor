import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolSuccess } from '../../helpers/errors'
import { formatNumber } from '../../helpers/units'
import {
  countRoomsByFloor,
  getFloorDisplayName,
  getFloorMetrics,
  getFloorShortTag,
  getOrderedFloors,
  noActiveProjectError,
  readFloorElevations,
} from './helpers'

export async function handleListFloors(operations: SceneOperations): Promise<ToolResult> {
  const active = operations.getActiveScene()
  if (!active) {
    return noActiveProjectError()
  }

  const floors = getOrderedFloors(operations)
  const elevations = readFloorElevations(operations)
  const roomCounts = countRoomsByFloor(operations)

  let totalHeight = 0
  const lines = [
    `${floors.length} ${floors.length === 1 ? 'floor' : 'floors'} in "${active.name}":`,
  ]

  for (const floor of floors) {
    const displayName = getFloorDisplayName(floor)
    const { height, baseElevation } = getFloorMetrics(floor, elevations)
    totalHeight += height
    const rooms = roomCounts.get(floor.id) ?? 0
    const roomWord = rooms === 1 ? 'room' : 'rooms'
    lines.push(
      `- ${getFloorShortTag(floor)} ("${displayName}"): height ${formatNumber(height)} m, base elevation ${formatNumber(baseElevation)} m, ${rooms} ${roomWord}`,
    )
  }

  lines.push(`Total building height: ${formatNumber(Number(totalHeight.toFixed(2)))} m.`)

  return toolSuccess(lines.join('\n'))
}

export function registerListFloorsTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'list_floors',
    {
      title: 'List floors',
      description:
        'List all floors of the active project from bottom to top with their height, base elevation, and room count.',
      inputSchema: z.object({}),
    },
    async () => handleListFloors(operations),
  )
}
