import type { McpServer } from '@modelcontextprotocol/server'
import { getScaledDimensions, type ItemNode, type LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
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
  findRoomByName,
  getAllProjectRooms,
  readLotBoundsForRooms,
  unknownRoomError,
} from '../rooms/helpers'
import {
  formatItemDimensions,
  type ItemBssObject,
  isCeilingAttachedAsset,
  isWallAttachedAsset,
  reconcileItemBss,
} from './bss'
import { ITEM_CATEGORIES, type ItemCategory } from './catalog'
import { getAllItems, itemMatchesRoom, resolveItemFloorId } from './helpers'

export type ListItemsInput = {
  floor?: FloorTarget
  room?: string
  category?: ItemCategory | string
}

function formatFloorHeading(floor: LevelNode): string {
  const displayName = getFloorDisplayName(floor)
  if (isAiArchitectRoofFloor(floor)) {
    return `Roof ("${displayName}"):`
  }
  return `Floor ${floor.level} ("${displayName}"):`
}

function formatItemSummaryDetails(item: ItemNode, bss: ItemBssObject): string {
  if (isWallAttachedAsset(item.asset)) {
    const elev = bss.elevation ?? Math.max(0, Number(item.position[1].toFixed(2)))
    if (bss.against) {
      return `against ${bss.against}, elevation ${formatNumber(elev)} m`
    }
    return `wall-attached, elevation ${formatNumber(elev)} m`
  }
  if (isCeilingAttachedAsset(item.asset)) {
    return `ceiling, facing ${bss.facing ?? 'south'}`
  }
  if (bss.on) {
    return `on "${bss.on}", facing ${bss.facing ?? 'south'}`
  }
  return `facing ${bss.facing ?? 'south'}`
}

export async function handleListItems(
  operations: SceneOperations,
  input: ListItemsInput = {},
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
  const roomFilter = input.room !== undefined ? findRoomByName(allRooms, input.room) : undefined
  if (input.room !== undefined && !roomFilter) {
    return unknownRoomError(allRooms, input.room)
  }

  if (input.category !== undefined) {
    if (
      typeof input.category !== 'string' ||
      !ITEM_CATEGORIES.includes(input.category as ItemCategory)
    ) {
      return toolError(
        'invalid_parameter',
        `Invalid category "${String(input.category)}".`,
        `Use one of: ${ITEM_CATEGORIES.join(', ')}.`,
      )
    }
  }

  const nodes = operations.getNodes()
  const lotBounds = readLotBoundsForRooms(operations)
  const allItems = getAllItems(operations)

  const sections: string[] = []
  let totalItems = 0

  for (const floor of targetFloors) {
    const entries: Array<{ item: ItemNode; bss: ItemBssObject }> = []
    for (const item of allItems) {
      if (input.category && item.asset.category !== input.category) continue
      if (resolveItemFloorId(item, nodes) !== floor.id) continue

      const bss = reconcileItemBss({ item, nodes, orderedFloors, lotBounds })
      if (roomFilter && !itemMatchesRoom({ item, bss, room: roomFilter, nodes })) {
        continue
      }
      entries.push({ item, bss })
    }

    if (entries.length === 0) continue
    entries.sort((a, b) =>
      (a.item.name ?? a.item.asset.name).localeCompare(b.item.name ?? b.item.asset.name),
    )

    totalItems += entries.length
    const lines = [formatFloorHeading(floor)]
    for (const { item, bss } of entries) {
      const dims = getScaledDimensions(item)
      const itemName = item.name ?? item.asset.name
      lines.push(
        `- "${itemName}" (${item.asset.id}, ${item.asset.category}): ${formatItemDimensions(dims)}, ${formatItemSummaryDetails(item, bss)}`,
      )
      lines.push(`  bss: ${JSON.stringify(bss)}`)
    }
    sections.push(lines.join('\n'))
  }

  if (totalItems === 0) {
    return toolSuccess('No items found. Call create_item to place furniture or equipment.')
  }

  const noun = totalItems === 1 ? 'item' : 'items'
  return toolSuccess(`${totalItems} ${noun} in "${active.name}":\n\n${sections.join('\n\n')}`)
}

export function registerListItemsTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'list_items',
    {
      title: 'List items',
      description:
        'List placed furniture, appliances, and fixtures in the active project (optionally filtered by floor, room, or category) with live-reconciled BSS.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional floor index (0, 1, ...) or "roof" to filter by.'),
        room: z.string().optional().describe('Optional room name (case-insensitive) to filter by.'),
        category: z
          .enum(ITEM_CATEGORIES)
          .optional()
          .describe(
            'Optional category filter: "furniture", "kitchen", "bathroom", "appliance", or "outdoor".',
          ),
      }),
    },
    async (args) => handleListItems(operations, args),
  )
}
