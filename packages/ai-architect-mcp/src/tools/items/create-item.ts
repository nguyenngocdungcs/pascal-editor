import type { McpServer } from '@modelcontextprotocol/server'
import type { ItemNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { formatWarningsLine } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  resolveFloorTarget,
  saveDraftOrRollback,
  unknownFloorError,
} from '../floors/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { readLotBoundsForRooms, runScopedHistoryStep } from '../rooms/helpers'
import {
  formatItemDimensions,
  ItemBssInputSchema,
  type ItemBssObject,
  resolveItemPlacement,
  validateAndNormalizeItemBss,
} from './bss'
import { findCatalogAsset, findClosestAssetIds } from './catalog'
import {
  findProjectDuplicateName,
  generateDefaultItemName,
  placeItemViaCore,
  suggestUniqueItemName,
  validateItemName,
} from './helpers'

export type CreateItemInput = {
  asset: string
  floor: FloorTarget
  name?: string
  bss: ItemBssObject | Record<string, unknown>
}

export async function handleCreateItem(
  operations: SceneOperations,
  input: CreateItemInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = resolveFloorTarget(orderedFloors, input.floor)
  if (!targetFloor) {
    return unknownFloorError(orderedFloors, input.floor)
  }

  const asset = findCatalogAsset(input.asset)
  if (!asset) {
    const suggestions = findClosestAssetIds(input.asset, 5)
    const fix =
      suggestions.length > 0
        ? `Call search_items or try one of: ${suggestions.map((id) => `"${id}"`).join(', ')}.`
        : 'Call search_items to list valid catalog asset IDs.'
    return toolError('unknown_asset', `Unknown catalog asset "${input.asset}".`, fix)
  }

  const validated = validateAndNormalizeItemBss(input.bss, asset)
  if (!validated.ok) return validated.error

  let itemName: string
  if (input.name !== undefined) {
    const validatedName = validateItemName(input.name)
    if (!validatedName.ok) return validatedName.error
    itemName = validatedName.name
    const dup = findProjectDuplicateName(operations, itemName)
    if (dup) {
      const suggested = suggestUniqueItemName(operations, itemName)
      return toolError(
        'duplicate_name',
        `A ${dup.kind} named "${dup.name}" already exists in this project.`,
        `Choose a unique name (such as "${suggested}"), or omit "name" to auto-generate one.`,
      )
    }
  } else {
    itemName = generateDefaultItemName(operations, asset.name)
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveItemPlacement({
    validated: validated.value,
    asset,
    targetFloor,
    orderedFloors,
    nodes: operations.getNodes(),
    lotBounds,
  })
  if (!resolved.ok) return resolved.error

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  const placeResult = runScopedHistoryStep(operations, () => {
    const placed = placeItemViaCore({
      operations,
      targetFloor,
      entry: resolved.value.entry,
      itemName,
    })
    if (!placed.ok) return placed
    const createdNode = operations.getNode(placed.itemId) as ItemNode | null
    operations.updateNode(placed.itemId, {
      name: itemName,
      metadata: { ...(createdNode?.metadata ?? {}), bss: resolved.value.bss },
    })
    return placed
  })

  if (!placeResult.ok) {
    operations.loadJSON(previousGraph)
    return placeResult.error
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_item', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const dims = (asset.dimensions ?? [1, 1, 1]) as [number, number, number]
  const lines = [
    `Created item "${itemName}" (${asset.id}) on ${getFloorLabel(targetFloor)}: ${formatItemDimensions(dims)}, ${resolved.value.summary}.`,
    `BSS: ${JSON.stringify(resolved.value.bss)}`,
  ]
  if (validated.value.defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${validated.value.defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export function registerCreateItemTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_item',
    {
      title: 'Create item',
      description:
        'Place a catalog item (furniture, appliance, kitchen, bathroom, or outdoor) on a floor, against a wall, on a ceiling, or on top of another item using BSS placement and compass directions (north, south, east, west).',
      inputSchema: z.object({
        asset: z
          .string()
          .describe(
            'Catalog asset ID from search_items (e.g. "sofa", "double-bed", "air-conditioning").',
          ),
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .describe('Target floor index (0, 1, ...) or "roof".'),
        name: z
          .string()
          .optional()
          .describe('Optional unique name in the project (defaults to "<Asset Name> <n>").'),
        bss: ItemBssInputSchema.describe(
          'Item BSS placement configuration (in, against, on, *_of, from, or at; plus optional align, offset, gap, facing, or elevation).',
        ),
      }),
    },
    async (args) => handleCreateItem(operations, args),
  )
}
