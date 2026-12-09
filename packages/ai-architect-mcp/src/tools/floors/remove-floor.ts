import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { formatWarningsLine } from '../../helpers/units'
import {
  countRoomsByFloor,
  type FloorTarget,
  findRoofFloor,
  formatFloorsNowLine,
  getFloorDisplayName,
  getFloorLabel,
  getOrderedFloors,
  getPascalRoofContainerLevels,
  getTopStandardFloor,
  isAiArchitectRoofFloor,
  noActiveProjectError,
  readFloorElevations,
  resolveFloorTarget,
  saveDraftOrRollback,
  unknownFloorError,
} from './helpers'

export type RemoveFloorInput = {
  floor: FloorTarget
}

export async function handleRemoveFloor(
  operations: SceneOperations,
  input: RemoveFloorInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const existingFloors = getOrderedFloors(operations)
  const target = resolveFloorTarget(existingFloors, input.floor)
  if (!target) {
    return unknownFloorError(existingFloors, input.floor)
  }

  const isRoof = isAiArchitectRoofFloor(target)
  const displayName = getFloorDisplayName(target)

  if (!isRoof && target.level === 0) {
    return toolError(
      'cannot_remove_ground_floor',
      'Floor 0 (ground floor) cannot be removed.',
      'Use update_floor with floor: 0 to modify the ground floor.',
    )
  }

  if (!isRoof) {
    const topStandard = getTopStandardFloor(existingFloors)
    if (topStandard && target.id !== topStandard.id) {
      return toolError(
        'cannot_remove_middle_floor',
        `Floor ${target.level} ("${displayName}") is not the topmost standard floor.`,
        `Remove the topmost standard floor (${topStandard.level}) first.`,
      )
    }
  }

  const roomCount = countRoomsByFloor(operations).get(target.id) ?? 0
  const roof = !isRoof ? findRoofFloor(existingFloors) : undefined
  const pascalContainers = getPascalRoofContainerLevels(operations)
  const previousGraph = operations.exportSceneGraph()

  operations.runAsSingleHistoryStep(() => {
    operations.deleteNode(target.id, true)
    if (roof) {
      operations.updateNode(roof.id, { level: roof.level - 1 })
    }
    const maxVisibleAfterRemove = existingFloors
      .filter((f) => f.id !== target.id)
      .reduce((max, f) => {
        const effectiveLevel = roof && f.id === roof.id ? f.level - 1 : f.level
        return Math.max(max, effectiveLevel)
      }, 0)
    pascalContainers.forEach((container, idx) => {
      const nextLevel = maxVisibleAfterRemove + 1 + idx
      if (container.level !== nextLevel) {
        operations.updateNode(container.id, { level: nextLevel })
      }
    })
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_floor', previousGraph)
  if (saveErr) return saveErr

  const floors = getOrderedFloors(operations)
  const elevations = readFloorElevations(operations)
  const roomWord = roomCount === 1 ? 'room' : 'rooms'

  return toolSuccess(
    [
      `Removed ${getFloorLabel(target)} ("${displayName}") and ${roomCount} ${roomWord} on it.`,
      formatFloorsNowLine(floors, elevations),
      formatWarningsLine(0),
    ].join('\n'),
  )
}

export function registerRemoveFloorTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'remove_floor',
    {
      title: 'Remove floor',
      description:
        'Remove the roof floor or the topmost standard floor (along with everything on it) from the active project.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .describe('Target floor to remove: zero-based integer index or "roof".'),
      }),
    },
    async (args) => handleRemoveFloor(operations, args),
  )
}
