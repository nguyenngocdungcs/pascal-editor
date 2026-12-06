import type { McpServer } from '@modelcontextprotocol/server'
import type { CatalogAsset } from '@pascal-app/core/agent-operations'
import type { ItemNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
import { formatWarningsLine } from '../../helpers/units'
import {
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  saveDraftOrRollback,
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
import { findCatalogAsset } from './catalog'
import {
  findItemByName,
  findProjectDuplicateName,
  getAllItems,
  placeItemViaCore,
  resolveItemFloorId,
  suggestUniqueItemName,
  syncRenamedEntityInItemBss,
  unknownItemError,
  validateItemName,
} from './helpers'

export type UpdateItemInput = {
  name: string
  new_name?: string
  bss: ItemBssObject | Record<string, unknown>
}

export async function handleUpdateItem(
  operations: SceneOperations,
  input: UpdateItemInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allItems = getAllItems(operations)
  const existing = findItemByName(allItems, input.name)
  if (!existing) {
    return unknownItemError(allItems, input.name)
  }

  const existingName = existing.name ?? existing.asset.name
  const childItems = allItems.filter((i) => i.parentId === existing.id)
  if (childItems.length > 0) {
    const childNames = childItems.map((c) => `"${c.name ?? c.asset.name}"`).join(', ')
    return toolError(
      'has_child_items',
      `Cannot update "${existingName}" while ${childItems.length} child ${childItems.length === 1 ? 'item rests' : 'items rest'} on it (${childNames}).`,
      `Remove the child items first with remove_item (${childNames}), update "${existingName}", and place them again.`,
    )
  }

  let nextName = existingName
  if (input.new_name !== undefined) {
    const validatedName = validateItemName(input.new_name)
    if (!validatedName.ok) return validatedName.error
    nextName = validatedName.name
    if (normalizeName(nextName) !== normalizeName(existingName)) {
      const dup = findProjectDuplicateName(operations, nextName, existing.id)
      if (dup) {
        const suggested = suggestUniqueItemName(operations, nextName, existing.id)
        return toolError(
          'duplicate_name',
          `A ${dup.kind} named "${dup.name}" already exists in this project.`,
          `Choose a unique name (such as "${suggested}").`,
        )
      }
    }
  }

  const nodes = operations.getNodes()
  const orderedFloors = getOrderedFloors(operations)
  const floorId = resolveItemFloorId(existing, nodes)
  const targetFloor = floorId ? orderedFloors.find((f) => f.id === floorId) : undefined
  if (!targetFloor) {
    return toolError(
      'unknown_floor',
      `Item "${existingName}" is not attached to a valid floor.`,
      'Check the project floor structure.',
    )
  }

  const asset: CatalogAsset = findCatalogAsset(existing.asset.id) ?? { ...existing.asset }
  const validated = validateAndNormalizeItemBss(input.bss, asset)
  if (!validated.ok) return validated.error

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveItemPlacement({
    validated: validated.value,
    asset,
    targetFloor,
    orderedFloors,
    nodes,
    lotBounds,
    excludeItemId: existing.id,
  })
  if (!resolved.ok) return resolved.error

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  const updateResult = runScopedHistoryStep(operations, () => {
    operations.deleteNode(existing.id, true)

    const placed = placeItemViaCore({
      operations,
      targetFloor,
      entry: resolved.value.entry,
      itemName: nextName,
    })
    if (!placed.ok) return placed

    const newNode = operations.getNode(placed.itemId) as ItemNode | null
    operations.updateNode(placed.itemId, {
      name: nextName,
      metadata: { ...(newNode?.metadata ?? {}), bss: resolved.value.bss },
    })

    if (normalizeName(nextName) !== normalizeName(existingName)) {
      syncRenamedEntityInItemBss(operations, existingName, nextName)
    }

    return placed
  })

  if (!updateResult.ok) {
    operations.loadJSON(previousGraph)
    return updateResult.error
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_item', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const dims = (asset.dimensions ?? [1, 1, 1]) as [number, number, number]
  const nameLabel =
    normalizeName(nextName) !== normalizeName(existingName)
      ? `"${existingName}" -> "${nextName}"`
      : `"${nextName}"`

  const lines = [
    `Updated item ${nameLabel} (${asset.id}) on ${getFloorLabel(targetFloor)}: ${formatItemDimensions(dims)}, ${resolved.value.summary}.`,
    `BSS: ${JSON.stringify(resolved.value.bss)}`,
    formatWarningsLine(newWarningsCount),
  ]

  return toolSuccess(lines.join('\n'))
}

export function registerUpdateItemTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'update_item',
    {
      title: 'Update item',
      description:
        'Replace the full BSS configuration (PUT semantics) of an existing item and optionally rename it. Rejects editing items that currently host child items on their surface.',
      inputSchema: z.object({
        name: z.string().describe('Current item name (case-insensitive).'),
        new_name: z.string().optional().describe('Optional new unique name.'),
        bss: ItemBssInputSchema.describe(
          'Complete new BSS configuration replacing the existing BSS (PUT). Read current BSS via list_items first.',
        ),
      }),
    },
    async (args) => handleUpdateItem(operations, args),
  )
}
