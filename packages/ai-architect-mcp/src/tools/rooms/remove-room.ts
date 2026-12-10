import type { McpServer } from '@modelcontextprotocol/server'
import { ROOM_OPERATIONS } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { formatWarningsLine } from '../../helpers/units'
import {
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  saveDraftOrRollback,
} from '../floors/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import {
  applyAgentOp,
  findRoomByName,
  getAllProjectRooms,
  readLotBoundsForRooms,
  runScopedHistoryStep,
  syncLevelOpenSides,
  unknownRoomError,
} from './helpers'

export type RemoveRoomInput = {
  name: string
}

export async function handleRemoveRoom(
  operations: SceneOperations,
  input: RemoveRoomInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allRooms = getAllProjectRooms(operations)
  const targetRoom = findRoomByName(allRooms, input.name)
  if (!targetRoom) {
    return unknownRoomError(allRooms, input.name)
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = orderedFloors.find((f) => f.id === targetRoom.parentId)
  const floorLabel = targetFloor ? getFloorLabel(targetFloor) : 'floor 0'

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    const outcome = runScopedHistoryStep(operations, () => {
      const res = applyAgentOp(
        operations,
        ROOM_OPERATIONS.delete_zone,
        { zoneId: targetRoom.id, contents: 'delete' },
        targetRoom.parentId,
      )
      const conflicts = res.conflicts as Array<{ code: string; message: string }> | undefined
      if (conflicts && conflicts.length > 0) {
        return { ok: false as const, conflict: conflicts[0]! }
      }
      if (targetFloor) {
        syncLevelOpenSides(operations, targetFloor.id, readLotBoundsForRooms(operations))
      }
      return { ok: true as const }
    })

    if (!outcome.ok) {
      operations.loadJSON(previousGraph)
      return toolError(
        'cannot_remove_room',
        `Cannot remove "${targetRoom.name}" because all of its walls are shared with adjacent rooms.`,
        'Remove or resize an adjacent room first so at least one wall belongs only to this room.',
      )
    }
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return toolError(
        'cannot_remove_room',
        error.message,
        'Ensure the room can be removed without breaking required adjacent structure.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'remove_room', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  return toolSuccess(
    [`Removed "${targetRoom.name}" from ${floorLabel}.`, formatWarningsLine(newWarningsCount)].join(
      '\n',
    ),
  )
}

export function registerRemoveRoomTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'remove_room',
    {
      title: 'Remove room',
      description:
        'Remove a room by name (case-insensitive), deleting walls that belong only to it while keeping walls shared with adjacent rooms.',
      inputSchema: z.object({
        name: z.string().describe('Name of the room to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveRoom(operations, args),
  )
}
