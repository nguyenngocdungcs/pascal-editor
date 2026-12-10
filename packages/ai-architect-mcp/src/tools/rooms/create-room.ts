import type { McpServer } from '@modelcontextprotocol/server'
import { createRoom, ROOM_OPERATIONS } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNodeId, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import {
  DEFAULT_EXTERIOR_WALL_THICKNESS_M,
  DEFAULT_INTERIOR_WALL_THICKNESS_M,
  formatNumber,
  formatWarningsLine,
} from '../../helpers/units'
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
import {
  BssInputSchema,
  type BssObject,
  rectToPolygon,
  resolveBssRect,
  validateAndNormalizeBss,
} from './bss'
import {
  applyAgentOp,
  ensureParentSeedClearOfChild,
  findRoomByName,
  getAllProjectRooms,
  readLotBoundsForRooms,
  runScopedHistoryStep,
  suggestDuplicateRoomName,
  syncLevelOpenSides,
  syncLevelWallThicknesses,
  syncRoomSlabThickness,
  validateRoomName,
} from './helpers'

export type CreateRoomInput = {
  name: string
  floor?: FloorTarget
  bss: BssObject | Record<string, unknown>
}

export async function handleCreateRoom(
  operations: SceneOperations,
  input: CreateRoomInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const floorTarget: FloorTarget = input.floor ?? 0
  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = resolveFloorTarget(orderedFloors, floorTarget)
  if (!targetFloor) {
    return unknownFloorError(orderedFloors, floorTarget)
  }

  const validatedName = validateRoomName(input.name)
  if (!validatedName.ok) return validatedName.error
  const roomName = validatedName.name

  const allRooms = getAllProjectRooms(operations)
  const existingDuplicate = findRoomByName(allRooms, roomName)
  if (existingDuplicate) {
    const suggested = suggestDuplicateRoomName(allRooms, roomName)
    return toolError(
      'duplicate_name',
      `A room named "${existingDuplicate.name}" already exists in this project.`,
      `Choose a unique room name, such as "${suggested}".`,
    )
  }

  const validatedBss = validateAndNormalizeBss(input.bss)
  if (!validatedBss.ok) return validatedBss.error
  const bss = validatedBss.bss

  const lotBounds = readLotBoundsForRooms(operations)
  const resolvedPlacement = resolveBssRect(bss, {
    lotBounds,
    targetFloor,
    orderedFloors,
    allRooms,
    roomName,
  })
  if (!resolvedPlacement.ok) return resolvedPlacement.error
  const { rect, width, depth, area, appliedAlign, appliedGap } = resolvedPlacement.resolved
  const polygon = rectToPolygon(rect)

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    if (bss.mezzanine === true) {
      const hostRoom = findRoomByName(
        allRooms.filter((r) => r.parentId === targetFloor.id),
        bss.host_room!,
      )!
      const outcome = runScopedHistoryStep(operations, () => {
        const res = applyAgentOp(
          operations,
          ROOM_OPERATIONS.create_mezzanine,
          { hostZoneId: hostRoom.id, polygon },
          targetFloor.id,
        )
        const conflicts = res.conflicts as Array<{ code: string; message: string }> | undefined
        if (conflicts && conflicts.length > 0) {
          return { ok: false as const, conflict: conflicts[0]! }
        }
        const zoneId = res.zoneId as AnyNodeId | undefined
        if (!zoneId) {
          return {
            ok: false as const,
            conflict: { code: 'invalid_placement', message: 'Could not create mezzanine.' },
          }
        }
        const createdZone = operations.getNode(zoneId) as ZoneNode | null
        operations.updateNode(zoneId, {
          name: roomName,
          metadata: { ...(createdZone?.metadata ?? {}), bss },
        })
        syncRoomSlabThickness(operations, zoneId, targetFloor.id)
        return { ok: true as const, zoneId }
      })

      if (!outcome.ok) {
        operations.loadJSON(previousGraph)
        const code = outcome.conflict.code === 'too-small' ? 'invalid_size' : 'invalid_placement'
        return toolError(
          code,
          outcome.conflict.message,
          code === 'invalid_size'
            ? 'Increase mezzanine width/depth so its area is at least 1.0 m².'
            : `Ensure the mezzanine stays inside "${hostRoom.name}" and does not overlap another mezzanine.`,
        )
      }
    } else {
      runScopedHistoryStep(operations, () => {
        if (bss.in) {
          const parentRoom = findRoomByName(
            getAllProjectRooms(operations).filter((r) => r.parentId === targetFloor.id),
            bss.in,
          )
          if (parentRoom) {
            ensureParentSeedClearOfChild(operations, parentRoom, polygon)
          }
        }
        const res = applyAgentOp(
          operations,
          createRoom,
          {
            levelId: targetFloor.id,
            name: roomName,
            polygon,
            ...(bss.outdoor
              ? { outdoor: true }
              : { wallThickness: DEFAULT_INTERIOR_WALL_THICKNESS_M }),
          },
          targetFloor.id,
        )
        const zoneId = res.zoneId as AnyNodeId | undefined
        if (zoneId) {
          const createdZone = operations.getNode(zoneId) as ZoneNode | null
          operations.updateNode(zoneId, {
            metadata: { ...(createdZone?.metadata ?? {}), bss },
          })
        }
        if (!bss.outdoor) {
          syncLevelWallThicknesses(operations, targetFloor.id, lotBounds)
        }
        syncLevelOpenSides(operations, targetFloor.id, lotBounds)
        if (zoneId) {
          syncRoomSlabThickness(operations, zoneId, targetFloor.id)
        }
      })
    }
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      const code = error.code === 'invalid_polygon' ? 'invalid_size' : 'invalid_placement'
      return toolError(
        code,
        error.message,
        'Adjust bss dimensions or placement so the room forms a valid rectangle without conflicting with existing outdoor rooms.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_room', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const defaults: string[] = []
  if (input.floor === undefined) defaults.push('floor = 0')
  if (bss.gap === undefined && appliedGap !== undefined) {
    defaults.push(`gap = ${appliedGap} m`)
  }
  if (bss.align === undefined && appliedAlign !== undefined) {
    defaults.push(`align = ${appliedAlign}`)
  }
  if (bss.outdoor === undefined && bss.mezzanine !== true) {
    defaults.push('outdoor = false')
  }
  if (!bss.outdoor && !bss.mezzanine) {
    defaults.push(
      `wall = ${formatNumber(DEFAULT_EXTERIOR_WALL_THICKNESS_M)} m (exterior) / ${formatNumber(DEFAULT_INTERIOR_WALL_THICKNESS_M)} m (interior)`,
    )
  }

  const lines = [
    `Created "${roomName}" on ${getFloorLabel(targetFloor)}: ${formatNumber(width)} x ${formatNumber(depth)} m (${formatNumber(area)} m²).`,
    `BSS: ${JSON.stringify(bss)}`,
  ]
  if (defaults.length > 0) {
    lines.push(`Defaults used: ${defaults.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export function registerCreateRoomTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_room',
    {
      title: 'Create room',
      description:
        'Create a rectangular room (or mezzanine / outdoor area) on a floor using a BSS (Building Style Sheet) specification. Supports top-down nesting via bss.in: "<room>" (place an outer room first named after its remaining main space such as "Living & Kitchen" or "Master Bedroom", then nest child rooms like WCs or shafts inside it). Lot perimeter walls have a 0.1 m inset on each side (width/depth: "full" automatically uses the usable interior footprint on the lot, or the parent room bounds when "in" is used).',
      inputSchema: z.object({
        name: z
          .string()
          .describe('Unique room name in the project (1-120 characters, e.g. "Living Room").'),
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Target floor index (0, 1, ...) or "roof". Defaults to 0.'),
        bss: BssInputSchema.describe(
          'Building Style Sheet object specifying width, depth, placement anchor (in, north_of/south_of/east_of/west_of, from, above, or at), optional gap, align, outdoor, open_sides, open_to, mezzanine, and host_room.',
        ),
      }),
    },
    async (args) => handleCreateRoom(operations, args),
  )
}
