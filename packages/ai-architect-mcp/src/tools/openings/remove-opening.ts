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
import { findOpeningByName, getAllOpenings, unknownOpeningError } from './helpers'

export type RemoveOpeningInput = {
  name: string
}

export async function handleRemoveOpening(
  operations: SceneOperations,
  input: RemoveOpeningInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allOpenings = getAllOpenings(operations)
  const target = findOpeningByName(allOpenings, input.name)
  if (!target) {
    return unknownOpeningError(allOpenings, input.name)
  }

  const orderedFloors = getOrderedFloors(operations)
  const floorId = operations.resolveLevelId(target.id)
  const targetFloor = floorId ? orderedFloors.find((f) => f.id === floorId) : undefined
  const floorLabel = targetFloor ? getFloorLabel(targetFloor) : 'floor 0'

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  runScopedHistoryStep(operations, () => {
    operations.deleteNode(target.id, true)
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_opening', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  return toolSuccess(
    [`Removed "${target.name}" from ${floorLabel}.`, formatWarningsLine(newWarningsCount)].join(
      '\n',
    ),
  )
}

export function registerRemoveOpeningTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'remove_opening',
    {
      title: 'Remove opening',
      description: 'Remove an existing door or window from its wall by name (case-insensitive).',
      inputSchema: z.object({
        name: z.string().describe('Name of the opening to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveOpening(operations, args),
  )
}
