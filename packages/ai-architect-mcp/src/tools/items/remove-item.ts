import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolSuccess } from '../../helpers/errors'
import { formatWarningsLine } from '../../helpers/units'
import {
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  saveDraftOrRollback,
} from '../floors/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { runScopedHistoryStep } from '../rooms/helpers'
import { findItemByName, getAllItems, resolveItemFloorId, unknownItemError } from './helpers'

export type RemoveItemInput = {
  name: string
}

export async function handleRemoveItem(
  operations: SceneOperations,
  input: RemoveItemInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allItems = getAllItems(operations)
  const target = findItemByName(allItems, input.name)
  if (!target) {
    return unknownItemError(allItems, input.name)
  }

  const nodes = operations.getNodes()
  const orderedFloors = getOrderedFloors(operations)
  const floorId = resolveItemFloorId(target, nodes)
  const targetFloor = floorId ? orderedFloors.find((f) => f.id === floorId) : undefined
  const floorLabel = targetFloor ? getFloorLabel(targetFloor) : 'floor 0'

  const childItems = allItems
    .filter((i) => i.parentId === target.id)
    .sort((a, b) => (a.name ?? a.asset.name).localeCompare(b.name ?? b.asset.name))

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  runScopedHistoryStep(operations, () => {
    for (const child of childItems) {
      if (operations.getNode(child.id)) {
        operations.deleteNode(child.id, true)
      }
    }
    if (operations.getNode(target.id)) {
      operations.deleteNode(target.id, true)
    }
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_item', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const targetName = target.name ?? target.asset.name
  const childSuffix =
    childItems.length > 0
      ? ` (and ${childItems.length} child ${childItems.length === 1 ? 'item' : 'items'}: ${childItems.map((c) => `"${c.name ?? c.asset.name}"`).join(', ')})`
      : ''

  return toolSuccess(
    [
      `Removed item "${targetName}"${childSuffix} from ${floorLabel}.`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export function registerRemoveItemTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'remove_item',
    {
      title: 'Remove item',
      description:
        'Remove an item by name (case-insensitive), also deleting any child items resting directly on its surface.',
      inputSchema: z.object({
        name: z.string().describe('Name of the item to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveItem(operations, args),
  )
}
