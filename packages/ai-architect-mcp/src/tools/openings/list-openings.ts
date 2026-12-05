import type { McpServer } from '@modelcontextprotocol/server'
import type { DoorNode, LevelNode, WallNode, WindowNode, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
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
import { findRoomByName, getAllProjectRooms, unknownRoomError } from '../rooms/helpers'
import {
  formatOpeningTypeLabel,
  type OpeningKind,
  OpeningKindSchema,
  parseOpeningOnString,
  reconcileOpeningBss,
} from './bss'
import type { OpeningNode } from './helpers'

export type ListOpeningsInput = {
  floor?: FloorTarget
  room?: string
  kind?: OpeningKind
}

function formatFloorHeading(floor: LevelNode): string {
  const displayName = getFloorDisplayName(floor)
  if (isAiArchitectRoofFloor(floor)) {
    return `Roof ("${displayName}"):`
  }
  return `Floor ${floor.level} ("${displayName}"):`
}

export async function handleListOpenings(
  operations: SceneOperations,
  input: ListOpeningsInput = {},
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
  let roomFilterName: string | undefined
  if (input.room !== undefined) {
    const matchedRoom = findRoomByName(allRooms, input.room)
    if (!matchedRoom) {
      return unknownRoomError(allRooms, input.room)
    }
    roomFilterName = normalizeName(matchedRoom.name)
  }

  if (input.kind !== undefined) {
    const parsedKind = OpeningKindSchema.safeParse(input.kind)
    if (!parsedKind.success) {
      return toolError(
        'invalid_parameter',
        `Invalid kind filter "${String(input.kind)}".`,
        'Use kind: "door" or "window".',
      )
    }
  }

  const allDoors = operations.findNodes({ type: 'door' }) as DoorNode[]
  const allWindows = operations.findNodes({ type: 'window' }) as WindowNode[]
  const allOpenings: OpeningNode[] = [...allDoors, ...allWindows]

  const sections: string[] = []
  let totalOpenings = 0

  for (const floor of targetFloors) {
    const floorWalls = operations.findNodes({ type: 'wall', parentId: floor.id }) as WallNode[]
    if (floorWalls.length === 0) continue

    const wallMap = new Map<string, WallNode>(floorWalls.map((w) => [w.id, w]))
    const floorRooms = (
      operations.findNodes({ type: 'zone', parentId: floor.id }) as ZoneNode[]
    ).filter((z) => z.spaceRole === 'room' || z.spaceRole === undefined)

    const entries: Array<{
      opening: OpeningNode
      bss: ReturnType<typeof reconcileOpeningBss>
    }> = []

    for (const opening of allOpenings) {
      if (input.kind && opening.type !== input.kind) continue
      const hostId = opening.parentId ?? opening.wallId
      if (!hostId) continue
      const wall = wallMap.get(hostId)
      if (!wall) continue

      const bss = reconcileOpeningBss(opening, wall, floorRooms)
      if (roomFilterName !== undefined) {
        const parsedOn = parseOpeningOnString(bss.on)
        if (!parsedOn.ok || normalizeName(parsedOn.room) !== roomFilterName) {
          continue
        }
      }
      entries.push({ opening, bss })
    }

    if (entries.length === 0) continue
    entries.sort((a, b) => (a.opening.name ?? '').localeCompare(b.opening.name ?? ''))
    totalOpenings += entries.length

    const lines = [formatFloorHeading(floor)]
    for (const { opening, bss } of entries) {
      const typeLabel = formatOpeningTypeLabel(opening.type, bss)
      const sillPart =
        opening.type === 'window' && bss.sill !== undefined
          ? `, sill ${formatNumber(bss.sill)} m`
          : ''
      lines.push(
        `- "${opening.name ?? opening.type}": ${opening.type} (${typeLabel}), ${formatNumber(bss.width)} x ${formatNumber(bss.height)} m${sillPart}`,
      )
      lines.push(`  bss: ${JSON.stringify(bss)}`)
    }
    sections.push(lines.join('\n'))
  }

  if (totalOpenings === 0) {
    return toolSuccess('No openings found. Call create_opening to add one.')
  }

  const noun = totalOpenings === 1 ? 'opening' : 'openings'
  return toolSuccess(`${totalOpenings} ${noun} in "${active.name}":\n\n${sections.join('\n\n')}`)
}

export function registerListOpeningsTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'list_openings',
    {
      title: 'List openings',
      description:
        'List doors and windows in the active project (optionally filtered by floor, room, or kind) with dimensions, types, and reconciled BSS.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional floor index (0, 1, ...) or "roof" to filter by.'),
        room: z.string().optional().describe('Optional room name to filter by (case-insensitive).'),
        kind: OpeningKindSchema.optional().describe(
          'Optional opening kind filter: "door" or "window".',
        ),
      }),
    },
    async (args) => handleListOpenings(operations, args),
  )
}
