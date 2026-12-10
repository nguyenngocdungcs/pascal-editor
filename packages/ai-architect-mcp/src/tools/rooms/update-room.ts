import type { McpServer } from '@modelcontextprotocol/server'
import {
  type NodeChange,
  type Point,
  type StructurePlan,
  setWallGeometry,
  setZoneEdges,
} from '@pascal-app/core'
import { createRoom, ROOM_OPERATIONS } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import { type AnyNodeId, generateId, type WallNode, type ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
import {
  DEFAULT_INTERIOR_WALL_THICKNESS_M,
  formatNumber,
  formatWarningsLine,
  roundToGrid,
} from '../../helpers/units'
import { syncRenamedEntityInCrossFloorBss } from '../cross-floor/placement'
import { syncRenamedEntityInExteriorBss } from '../exterior/helpers'
import {
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  saveDraftOrRollback,
} from '../floors/helpers'
import { syncRenamedEntityInItemBss } from '../items/helpers'
import { syncRenamedRoomInOpenings } from '../openings/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import {
  BssInputSchema,
  type BssObject,
  getRoomEnvelopeBounds,
  isPlainObject,
  polygonBounds,
  type Rect2D,
  rectToPolygon,
  resolveBssRect,
  syncRenamedRoomInBss,
  validateAndNormalizeBss,
} from './bss'
import {
  type CascadeUpdateSummary,
  cascadeRelocateNonRoomDependents,
  collectRoomDependents,
  detachCascadeDependentsBeforeRebuild,
  formatCascadeUpdatesLine,
  isRoomGeometryChanged,
  rebuildDependentRoomsFromSnapshots,
  removeRebuildZonesCleanly,
  shouldUseCascadeRebuildPath,
} from './cascade-bss'
import {
  applyAgentOp,
  computeRoomMetrics,
  findRoomByName,
  getAllProjectRooms,
  readLotBoundsForRooms,
  reconcileRoomBss,
  runScopedHistoryStep,
  suggestDuplicateRoomName,
  syncLevelOpenSides,
  syncLevelWallThicknesses,
  syncRoomSlabThickness,
  unknownRoomError,
  validateRoomName,
} from './helpers'

export type UpdateRoomInput = {
  name: string
  new_name?: string
  bss?: BssObject | Record<string, unknown>
}

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

function structurePlanToPatches(changes: readonly NodeChange[]): Patch[] {
  return changes.map((c) =>
    c.op === 'create'
      ? {
          op: 'create' as const,
          node: c.node,
          parentId: (c.node.parentId ?? undefined) as AnyNodeId | undefined,
        }
      : c.op === 'update'
        ? { op: 'update' as const, id: c.id as AnyNodeId, data: c.data }
        : { op: 'delete' as const, id: c.id as AnyNodeId, cascade: true },
  )
}

function applyStructurePlan(operations: SceneOperations, plan: StructurePlan): boolean {
  if (plan.conflicts && plan.conflicts.length > 0) return false
  if (plan.changes.length > 0) {
    operations.applyPatch(structurePlanToPatches(plan.changes))
  }
  return true
}

/**
 * Find the single wall along an axis-aligned side of a rectangular room, if one exists.
 */
function findSingleWallOnSide(
  walls: readonly WallNode[],
  side: 'north' | 'south' | 'west' | 'east',
  rect: Rect2D,
): WallNode | null {
  const eps = 1e-2
  const matches = walls.filter((w) => {
    if (Math.abs(w.curveOffset ?? 0) > eps) return false
    if (side === 'north' || side === 'south') {
      const targetZ = side === 'north' ? rect.minZ : rect.maxZ
      if (Math.abs(w.start[1] - targetZ) > eps || Math.abs(w.end[1] - targetZ) > eps) return false
      const wMinX = Math.min(w.start[0], w.end[0])
      const wMaxX = Math.max(w.start[0], w.end[0])
      return wMinX <= rect.maxX - eps && wMaxX >= rect.minX + eps
    }
    const targetX = side === 'west' ? rect.minX : rect.maxX
    if (Math.abs(w.start[0] - targetX) > eps || Math.abs(w.end[0] - targetX) > eps) return false
    const wMinZ = Math.min(w.start[1], w.end[1])
    const wMaxZ = Math.max(w.start[1], w.end[1])
    return wMinZ <= rect.maxZ - eps && wMaxZ >= rect.minZ + eps
  })
  if (matches.length !== 1) return null
  const wall = matches[0]!
  // Ensure this wall covers at least the room's full edge span (no partial stub).
  if (side === 'north' || side === 'south') {
    const wMinX = Math.min(wall.start[0], wall.end[0])
    const wMaxX = Math.max(wall.start[0], wall.end[0])
    return wMinX <= rect.minX + eps && wMaxX >= rect.maxX - eps ? wall : null
  }
  const wMinZ = Math.min(wall.start[1], wall.end[1])
  const wMaxZ = Math.max(wall.start[1], wall.end[1])
  return wMinZ <= rect.minZ + eps && wMaxZ >= rect.maxZ - eps ? wall : null
}

function tryResizeEnclosedRoomViaWalls(
  operations: SceneOperations,
  levelId: AnyNodeId,
  oldRect: Rect2D,
  targetRect: Rect2D,
): boolean {
  let currentRect = { ...oldRect }
  const sides: Array<{
    side: 'north' | 'south' | 'west' | 'east'
    moved: boolean
    apply: () => { wallId: string; start: Point; end: Point; nextRect: Rect2D } | null
  }> = [
    {
      side: 'west',
      moved: Math.abs(targetRect.minX - oldRect.minX) > 1e-4,
      apply: () => {
        const walls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
        const wall = findSingleWallOnSide(walls, 'west', currentRect)
        if (!wall) return null
        const sIsMinZ = wall.start[1] <= wall.end[1]
        const start: Point = [targetRect.minX, sIsMinZ ? currentRect.minZ : currentRect.maxZ]
        const end: Point = [targetRect.minX, sIsMinZ ? currentRect.maxZ : currentRect.minZ]
        return { wallId: wall.id, start, end, nextRect: { ...currentRect, minX: targetRect.minX } }
      },
    },
    {
      side: 'east',
      moved: Math.abs(targetRect.maxX - oldRect.maxX) > 1e-4,
      apply: () => {
        const walls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
        const wall = findSingleWallOnSide(walls, 'east', currentRect)
        if (!wall) return null
        const sIsMinZ = wall.start[1] <= wall.end[1]
        const start: Point = [targetRect.maxX, sIsMinZ ? currentRect.minZ : currentRect.maxZ]
        const end: Point = [targetRect.maxX, sIsMinZ ? currentRect.maxZ : currentRect.minZ]
        return { wallId: wall.id, start, end, nextRect: { ...currentRect, maxX: targetRect.maxX } }
      },
    },
    {
      side: 'north',
      moved: Math.abs(targetRect.minZ - oldRect.minZ) > 1e-4,
      apply: () => {
        const walls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
        const wall = findSingleWallOnSide(walls, 'north', currentRect)
        if (!wall) return null
        const sIsMinX = wall.start[0] <= wall.end[0]
        const start: Point = [sIsMinX ? currentRect.minX : currentRect.maxX, targetRect.minZ]
        const end: Point = [sIsMinX ? currentRect.maxX : currentRect.minX, targetRect.minZ]
        return { wallId: wall.id, start, end, nextRect: { ...currentRect, minZ: targetRect.minZ } }
      },
    },
    {
      side: 'south',
      moved: Math.abs(targetRect.maxZ - oldRect.maxZ) > 1e-4,
      apply: () => {
        const walls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
        const wall = findSingleWallOnSide(walls, 'south', currentRect)
        if (!wall) return null
        const sIsMinX = wall.start[0] <= wall.end[0]
        const start: Point = [sIsMinX ? currentRect.minX : currentRect.maxX, targetRect.maxZ]
        const end: Point = [sIsMinX ? currentRect.maxX : currentRect.minX, targetRect.maxZ]
        return { wallId: wall.id, start, end, nextRect: { ...currentRect, maxZ: targetRect.maxZ } }
      },
    },
  ]

  for (const step of sides) {
    if (!step.moved) continue
    const planned = step.apply()
    if (!planned) return false
    try {
      const plan = setWallGeometry(operations.getNodes(), {
        wallId: planned.wallId,
        start: planned.start,
        end: planned.end,
        mintId: (kind) => generateId(kind),
      })
      if (!applyStructurePlan(operations, plan)) return false
      currentRect = planned.nextRect
    } catch {
      return false
    }
  }
  operations.deriveStructure([levelId])
  return true
}

function tryResizeMezzanineViaEdges(
  operations: SceneOperations,
  zoneId: AnyNodeId,
  targetRect: Rect2D,
): { ok: true } | { ok: false; message?: string; code?: string } {
  const zone = operations.getNode(zoneId) as ZoneNode | null
  if (!zone || zone.polygon.length !== 4) return { ok: false }
  const poly = zone.polygon
  const winding = Math.sign(
    poly.reduce((sum, p, i) => {
      const q = poly[(i + 1) % poly.length]!
      return sum + p[0] * q[1] - q[0] * p[1]
    }, 0),
  )
  if (winding === 0) return { ok: false }

  for (let edgeIndex = 0; edgeIndex < 4; edgeIndex++) {
    const start = poly[edgeIndex]!
    const end = poly[(edgeIndex + 1) % 4]!
    const dx = end[0] - start[0]
    const dz = end[1] - start[1]
    const len = Math.hypot(dx, dz)
    if (len < 1e-6) return { ok: false }
    // Outward normal used by resizeMezzanine is [(winding * dz) / len, -(winding * dx) / len]
    const nx = (winding * dz) / len
    const nz = -(winding * dx) / len
    let delta = 0
    if (Math.abs(nx + 1) < 1e-3 && Math.abs(nz) < 1e-3) {
      // West edge (outward = -x): positive distance pushes west (-x)
      delta = start[0] - targetRect.minX
    } else if (Math.abs(nx - 1) < 1e-3 && Math.abs(nz) < 1e-3) {
      // East edge (outward = +x): positive distance pushes east (+x)
      delta = targetRect.maxX - start[0]
    } else if (Math.abs(nz + 1) < 1e-3 && Math.abs(nx) < 1e-3) {
      // North edge (outward = -z): positive distance pushes north (-z)
      delta = start[1] - targetRect.minZ
    } else if (Math.abs(nz - 1) < 1e-3 && Math.abs(nx) < 1e-3) {
      // South edge (outward = +z): positive distance pushes south (+z)
      delta = targetRect.maxZ - start[1]
    } else {
      return { ok: false }
    }
    if (Math.abs(delta) <= 1e-4) continue
    const plan = setZoneEdges(operations.getNodes(), {
      zoneId,
      edgeIndex,
      distance: delta,
    })
    if (plan.conflicts && plan.conflicts.length > 0) {
      return {
        ok: false,
        code: plan.conflicts[0]!.code,
        message: plan.conflicts[0]!.message,
      }
    }
    applyStructurePlan(operations, plan)
  }
  operations.deriveStructure()
  return { ok: true }
}

function findTopNestedAncestor(
  startRoom: ZoneNode,
  startBss: BssObject,
  floorRooms: readonly ZoneNode[],
): ZoneNode | null {
  const byName = new Map<string, ZoneNode>(floorRooms.map((r) => [normalizeName(r.name), r]))
  const visited = new Set<string>([startRoom.id])
  let parentName = startBss.in
  let top: ZoneNode | null = null
  while (typeof parentName === 'string' && parentName.trim().length > 0) {
    const parent = byName.get(normalizeName(parentName))
    if (!parent || visited.has(parent.id)) break
    visited.add(parent.id)
    top = parent
    const rawBss = parent.metadata?.bss
    parentName = isPlainObject(rawBss) && typeof rawBss.in === 'string' ? rawBss.in : undefined
  }
  return top
}

export async function handleUpdateRoom(
  operations: SceneOperations,
  input: UpdateRoomInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allRooms = getAllProjectRooms(operations)
  const targetRoom = findRoomByName(allRooms, input.name)
  if (!targetRoom) {
    return unknownRoomError(allRooms, input.name)
  }

  const hasNewName = input.new_name !== undefined
  const hasBssPatch = input.bss !== undefined
  if (!hasNewName && !hasBssPatch) {
    return toolError(
      'nothing_to_update',
      'No update parameters were provided.',
      'Pass new_name and/or a non-empty bss object.',
    )
  }
  if (
    hasBssPatch &&
    isPlainObject(input.bss) &&
    Object.keys(input.bss).length === 0 &&
    !hasNewName
  ) {
    return toolError(
      'nothing_to_update',
      'bss patch is empty and no new_name was provided.',
      'Pass new_name and/or at least one bss key to update.',
    )
  }

  let nextName = targetRoom.name
  if (hasNewName) {
    const validatedName = validateRoomName(input.new_name!)
    if (!validatedName.ok) return validatedName.error
    nextName = validatedName.name
    if (normalizeName(nextName) !== normalizeName(targetRoom.name)) {
      const existing = findRoomByName(allRooms, nextName)
      if (existing) {
        const suggested = suggestDuplicateRoomName(allRooms, nextName)
        return toolError(
          'duplicate_name',
          `A room named "${existing.name}" already exists in this project.`,
          `Choose a unique room name, such as "${suggested}".`,
        )
      }
    }
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = orderedFloors.find((f) => f.id === targetRoom.parentId)
  if (!targetFloor) {
    return toolError(
      'unknown_floor',
      `Room "${targetRoom.name}" is not attached to a valid floor.`,
      'Check the project floor structure.',
    )
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const roomsById = new Map<string, ZoneNode>(allRooms.map((r) => [r.id, r]))
  const currentBss = reconcileRoomBss(
    targetRoom,
    targetFloor,
    orderedFloors,
    allRooms,
    lotBounds,
    roomsById,
  )

  let mergedBss: BssObject = currentBss
  let targetRect: Rect2D | null = null
  if (hasBssPatch) {
    const validated = validateAndNormalizeBss(input.bss)
    if (!validated.ok) return validated.error
    mergedBss = validated.bss

    const resolved = resolveBssRect(mergedBss, {
      lotBounds,
      targetFloor,
      orderedFloors,
      allRooms,
      roomName: nextName,
      excludeRoomId: targetRoom.id,
    })
    if (!resolved.ok) return resolved.error
    targetRect = resolved.resolved.rect
  }

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()
  let activeZoneId: AnyNodeId = targetRoom.id
  let cascadeSummary: CascadeUpdateSummary | null = null

  const applyRenameSyncIfNeeded = () => {
    if (hasNewName && normalizeName(nextName) !== normalizeName(targetRoom.name)) {
      operations.updateNode(targetRoom.id, { name: nextName })
      syncRenamedRoomInBss(operations, targetRoom.name, nextName)
      syncRenamedRoomInOpenings(operations, targetRoom.name, nextName)
      syncRenamedEntityInCrossFloorBss(operations, targetRoom.name, nextName)
      syncRenamedEntityInItemBss(operations, targetRoom.name, nextName)
      syncRenamedEntityInExteriorBss(operations, targetRoom.name, nextName)
    }
  }

  try {
    if (hasNewName && normalizeName(nextName) !== normalizeName(targetRoom.name)) {
      runScopedHistoryStep(operations, () => {
        applyRenameSyncIfNeeded()
      })
    }

    if (hasBssPatch && targetRect) {
      const oldRect = polygonBounds(targetRoom.polygon)
      const oldOutdoor = targetRoom.hasCeiling === false && targetRoom.floor?.support !== 'open'
      const oldMezzanine = targetRoom.floor?.support === 'open'
      const newOutdoor = mergedBss.outdoor === true
      const newMezzanine = mergedBss.mezzanine === true

      const oldHost = targetRoom.hostZoneId ? roomsById.get(targetRoom.hostZoneId) : undefined
      const sameHost =
        !newMezzanine ||
        (oldHost !== undefined &&
          mergedBss.host_room !== undefined &&
          normalizeName(oldHost.name) === normalizeName(mergedBss.host_room))

      const oldW = roundToGrid(oldRect.maxX - oldRect.minX)
      const oldD = roundToGrid(oldRect.maxZ - oldRect.minZ)
      const newW = roundToGrid(targetRect.maxX - targetRect.minX)
      const newD = roundToGrid(targetRect.maxZ - targetRect.minZ)
      const sameSize = Math.abs(oldW - newW) <= 1e-4 && Math.abs(oldD - newD) <= 1e-4
      const geometryChanged = isRoomGeometryChanged({
        targetRoom,
        targetRect,
        mergedBss,
        roomsById,
      })

      if (geometryChanged) {
        const collected = collectRoomDependents({
          operations,
          rootRoomId: targetRoom.id,
          rootRoomName: nextName,
          targetFloor,
          orderedFloors,
          lotBounds,
          targetRect,
        })
        if (!collected.ok) {
          operations.loadJSON(previousGraph)
          return collected.error
        }
        const dependents = collected.dependents

        const runCascadeRebuild = (
          rootZone: ZoneNode,
          rootName: string,
          rootRect: Rect2D,
          rootBss: BssObject,
          deps: typeof dependents,
          overrideTargetId?: AnyNodeId,
          overrideTargetBss?: BssObject,
        ):
          | { ok: true; rootId: AnyNodeId; trackedId: AnyNodeId; summary: CascadeUpdateSummary }
          | { ok: false; error: ToolErrorResult } => {
          const rootOutdoor = rootBss.outdoor === true
          const rootMez = rootBss.mezzanine === true
          let nextRootId: AnyNodeId = rootZone.id
          let nextTrackedId: AnyNodeId = overrideTargetId ?? rootZone.id
          let summary: CascadeUpdateSummary = {
            nestedRooms: [],
            mezzanines: [],
            anchoredRooms: [],
            doors: 0,
            windows: 0,
            stairs: 0,
            lightWells: 0,
            items: 0,
          }

          const stepOutcome = runScopedHistoryStep(operations, () => {
            detachCascadeDependentsBeforeRebuild(operations, deps)
            removeRebuildZonesCleanly(operations, targetFloor.id, [
              rootZone,
              ...deps.roomsToRebuild.map((r) => r.zone),
            ])

            if (rootMez) {
              const floorRoomsNow = getAllProjectRooms(operations).filter(
                (r) => r.parentId === targetFloor.id,
              )
              const hostRoom = findRoomByName(floorRoomsNow, rootBss.host_room!)!
              const mezRes = applyAgentOp(
                operations,
                ROOM_OPERATIONS.create_mezzanine,
                { hostZoneId: hostRoom.id, polygon: rectToPolygon(rootRect) },
                targetFloor.id,
              )
              const conflicts = mezRes.conflicts as
                | Array<{ code: string; message: string }>
                | undefined
              if (conflicts && conflicts.length > 0) {
                const code =
                  conflicts[0]!.code === 'too-small' ? 'invalid_size' : 'invalid_placement'
                return {
                  ok: false as const,
                  error: toolError(
                    code,
                    conflicts[0]!.message,
                    `Keep the mezzanine inside "${hostRoom.name}" with area >= 1.0 m².`,
                  ),
                }
              }
              nextRootId = mezRes.zoneId as AnyNodeId
              operations.updateNode(nextRootId, {
                name: rootName,
                metadata: { ...(operations.getNode(nextRootId)?.metadata ?? {}), bss: rootBss },
              })
            } else {
              const createRes = applyAgentOp(
                operations,
                createRoom,
                {
                  levelId: targetFloor.id,
                  name: rootName,
                  polygon: rectToPolygon(rootRect),
                  ...(rootOutdoor
                    ? { outdoor: true }
                    : { wallThickness: DEFAULT_INTERIOR_WALL_THICKNESS_M }),
                },
                targetFloor.id,
              )
              nextRootId = createRes.zoneId as AnyNodeId
              const created = operations.getNode(nextRootId) as ZoneNode | null
              operations.updateNode(nextRootId, {
                metadata: { ...(created?.metadata ?? {}), bss: rootBss },
              })
            }

            if (!overrideTargetId) {
              nextTrackedId = nextRootId
            }

            const rebuiltRoomsRes = rebuildDependentRoomsFromSnapshots({
              operations,
              targetFloor,
              orderedFloors,
              lotBounds,
              roomsToRebuild: deps.roomsToRebuild,
            })
            if (!rebuiltRoomsRes.ok) return rebuiltRoomsRes

            if (overrideTargetId) {
              const updatedTarget = findRoomByName(
                getAllProjectRooms(operations).filter((r) => r.parentId === targetFloor.id),
                nextName,
              )
              if (updatedTarget) {
                nextTrackedId = updatedTarget.id
                if (overrideTargetBss) {
                  operations.updateNode(updatedTarget.id, {
                    metadata: { ...(updatedTarget.metadata ?? {}), bss: overrideTargetBss },
                  })
                }
              }
            }

            syncLevelWallThicknesses(operations, targetFloor.id, lotBounds)
            syncLevelOpenSides(operations, targetFloor.id, lotBounds)
            syncRoomSlabThickness(operations, nextRootId, targetFloor.id)
            for (const rid of rebuiltRoomsRes.rebuiltIds) {
              syncRoomSlabThickness(operations, rid, targetFloor.id)
            }

            const relocRes = cascadeRelocateNonRoomDependents({
              operations,
              orderedFloors,
              lotBounds,
              dependents: deps,
            })
            if (!relocRes.ok) return relocRes

            summary = {
              nestedRooms: rebuiltRoomsRes.nestedRooms,
              mezzanines: rebuiltRoomsRes.mezzanines,
              anchoredRooms: rebuiltRoomsRes.anchoredRooms,
              doors: relocRes.doors,
              windows: relocRes.windows,
              stairs: relocRes.stairs,
              lightWells: relocRes.lightWells,
              items: relocRes.items,
            }
            return { ok: true as const }
          })

          if (!stepOutcome.ok) {
            return { ok: false, error: stepOutcome.error }
          }
          return { ok: true, rootId: nextRootId, trackedId: nextTrackedId, summary }
        }

        const isNestedChild = typeof mergedBss.in === 'string' || typeof currentBss.in === 'string'
        const freshTargetRoom = (operations.getNode(targetRoom.id) as ZoneNode | null) ?? targetRoom
        const floorRoomsNow = getAllProjectRooms(operations).filter(
          (r) => r.parentId === targetFloor.id,
        )
        const topAncestor =
          !oldMezzanine && !newMezzanine && typeof mergedBss.in === 'string'
            ? findTopNestedAncestor(freshTargetRoom, mergedBss, floorRoomsNow)
            : null

        if (topAncestor) {
          const ancestorBss = reconcileRoomBss(
            topAncestor,
            targetFloor,
            orderedFloors,
            getAllProjectRooms(operations),
            lotBounds,
            roomsById,
          )
          const ancestorRect = getRoomEnvelopeBounds(topAncestor, floorRoomsNow)
          const overrideMap = new Map<string, BssObject>([[targetRoom.id, mergedBss]])
          const parentCollected = collectRoomDependents({
            operations,
            rootRoomId: topAncestor.id,
            rootRoomName: topAncestor.name,
            targetFloor,
            orderedFloors,
            lotBounds,
            targetRect: ancestorRect,
            overrideRoomBss: overrideMap,
          })
          if (!parentCollected.ok) {
            operations.loadJSON(previousGraph)
            return parentCollected.error
          }
          const rebuiltParent = runCascadeRebuild(
            topAncestor,
            topAncestor.name,
            ancestorRect,
            ancestorBss,
            parentCollected.dependents,
            targetRoom.id,
            mergedBss,
          )
          if (!rebuiltParent.ok) {
            operations.loadJSON(previousGraph)
            return rebuiltParent.error
          }
          activeZoneId = rebuiltParent.trackedId
          cascadeSummary = {
            ...rebuiltParent.summary,
            nestedRooms: rebuiltParent.summary.nestedRooms.filter(
              (n) => normalizeName(n) !== normalizeName(nextName),
            ),
          }
        } else if (shouldUseCascadeRebuildPath(targetRoom, dependents)) {
          const rebuildRes = runCascadeRebuild(
            targetRoom,
            nextName,
            targetRect,
            mergedBss,
            dependents,
          )
          if (!rebuildRes.ok) {
            operations.loadJSON(previousGraph)
            return rebuildRes.error
          }
          activeZoneId = rebuildRes.trackedId
          cascadeSummary = rebuildRes.summary
        } else {
          let relocatedInFallback = false
          if (
            sameSize &&
            oldOutdoor === newOutdoor &&
            oldMezzanine === newMezzanine &&
            sameHost &&
            !isNestedChild
          ) {
            const dx = roundToGrid(targetRect.minX - oldRect.minX)
            const dz = roundToGrid(targetRect.minZ - oldRect.minZ)
            const moveOutcome = runScopedHistoryStep(operations, () => {
              const res = applyAgentOp(
                operations,
                ROOM_OPERATIONS.move_zone,
                { zoneId: activeZoneId, translate: [dx, dz], force: true },
                targetFloor.id,
              )
              const conflicts = res.conflicts as
                | Array<{ code: string; message: string }>
                | undefined
              if (conflicts && conflicts.length > 0 && res.changes === 0) {
                return { ok: false as const, conflict: conflicts[0]! }
              }
              const nextId = (res.zoneId as AnyNodeId | undefined) ?? activeZoneId
              if (!newOutdoor && !newMezzanine) {
                syncLevelWallThicknesses(operations, targetFloor.id, lotBounds)
              }
              return { ok: true as const, zoneId: nextId }
            })

            if (!moveOutcome.ok) {
              operations.loadJSON(previousGraph)
              return toolError(
                'invalid_placement',
                moveOutcome.conflict.message,
                'Adjust the placement so the room can move cleanly.',
              )
            }
            activeZoneId = moveOutcome.zoneId
          } else if (oldMezzanine && newMezzanine && sameHost) {
            const mezResult = runScopedHistoryStep(operations, () => {
              const dx = roundToGrid(targetRect!.minX - oldRect.minX)
              const dz = roundToGrid(targetRect!.minZ - oldRect.minZ)
              const edgeResize = tryResizeMezzanineViaEdges(operations, activeZoneId, targetRect!)
              if (edgeResize.ok) return { ok: true as const }
              if (edgeResize.code) {
                return {
                  ok: false as const,
                  code: edgeResize.code,
                  message: edgeResize.message ?? 'Invalid mezzanine bounds.',
                }
              }
              if (dx !== 0 || dz !== 0) {
                applyAgentOp(
                  operations,
                  ROOM_OPERATIONS.move_zone,
                  { zoneId: activeZoneId, translate: [dx, dz], force: true },
                  targetFloor.id,
                )
              }
              return { ok: false as const, code: 'recreate' }
            })

            if (!mezResult.ok) {
              operations.loadJSON(previousGraph)
              if (mezResult.code !== 'recreate') {
                const code = mezResult.code === 'too-small' ? 'invalid_size' : 'invalid_placement'
                return toolError(
                  code,
                  mezResult.message ?? 'Could not resize mezzanine.',
                  `Keep the mezzanine inside "${mergedBss.host_room}" with area >= 1.0 m².`,
                )
              }
              const hostRoom = findRoomByName(
                allRooms.filter((r) => r.parentId === targetFloor.id),
                mergedBss.host_room!,
              )!
              const recreated = runScopedHistoryStep(operations, () => {
                applyRenameSyncIfNeeded()
                detachCascadeDependentsBeforeRebuild(operations, dependents)
                applyAgentOp(
                  operations,
                  ROOM_OPERATIONS.delete_zone,
                  { zoneId: activeZoneId, contents: 'keep' },
                  targetFloor.id,
                )
                const res = applyAgentOp(
                  operations,
                  ROOM_OPERATIONS.create_mezzanine,
                  { hostZoneId: hostRoom.id, polygon: rectToPolygon(targetRect!) },
                  targetFloor.id,
                )
                const conflicts = res.conflicts as
                  | Array<{ code: string; message: string }>
                  | undefined
                if (conflicts && conflicts.length > 0) {
                  return { ok: false as const, conflict: conflicts[0]! }
                }
                const newId = res.zoneId as AnyNodeId
                operations.updateNode(newId, { name: nextName })
                return { ok: true as const, zoneId: newId }
              })
              if (!recreated.ok) {
                operations.loadJSON(previousGraph)
                const code =
                  recreated.conflict.code === 'too-small' ? 'invalid_size' : 'invalid_placement'
                return toolError(
                  code,
                  recreated.conflict.message,
                  `Keep the mezzanine inside "${hostRoom.name}" with area >= 1.0 m².`,
                )
              }
              activeZoneId = recreated.zoneId
            }
          } else if (!oldOutdoor && !newOutdoor && !oldMezzanine && !newMezzanine) {
            const hasSeparators =
              (targetRoom.boundarySeparatorIds?.length ?? 0) > 0 ||
              (currentBss.open_sides?.length ?? 0) > 0 ||
              (currentBss.open_to?.length ?? 0) > 0
            const resizedViaWalls =
              hasSeparators || (sameSize && isNestedChild)
                ? false
                : runScopedHistoryStep(operations, () => {
                    const ok = tryResizeEnclosedRoomViaWalls(
                      operations,
                      targetFloor.id,
                      oldRect,
                      targetRect!,
                    )
                    if (ok) {
                      syncLevelWallThicknesses(operations, targetFloor.id, lotBounds)
                    }
                    return ok
                  })

            if (!resizedViaWalls) {
              operations.loadJSON(previousGraph)
              const parentName =
                typeof mergedBss.in === 'string'
                  ? mergedBss.in
                  : typeof currentBss.in === 'string'
                    ? currentBss.in
                    : undefined
              const parentRoom = parentName
                ? findRoomByName(
                    allRooms.filter((r) => r.parentId === targetFloor.id),
                    parentName,
                  )
                : undefined

              if (parentRoom) {
                if (hasNewName && normalizeName(nextName) !== normalizeName(targetRoom.name)) {
                  runScopedHistoryStep(operations, () => {
                    applyRenameSyncIfNeeded()
                  })
                }
                const parentFloorRooms = getAllProjectRooms(operations).filter(
                  (r) => r.parentId === targetFloor.id,
                )
                const parentBss = reconcileRoomBss(
                  parentRoom,
                  targetFloor,
                  orderedFloors,
                  getAllProjectRooms(operations),
                  lotBounds,
                  roomsById,
                )
                const parentRect = getRoomEnvelopeBounds(parentRoom, parentFloorRooms)
                const overrideMap = new Map<string, BssObject>([[targetRoom.id, mergedBss]])
                const parentCollected = collectRoomDependents({
                  operations,
                  rootRoomId: parentRoom.id,
                  rootRoomName: parentRoom.name,
                  targetFloor,
                  orderedFloors,
                  lotBounds,
                  targetRect: parentRect,
                  overrideRoomBss: overrideMap,
                })
                if (!parentCollected.ok) {
                  operations.loadJSON(previousGraph)
                  return parentCollected.error
                }
                const rebuiltParent = runCascadeRebuild(
                  parentRoom,
                  parentRoom.name,
                  parentRect,
                  parentBss,
                  parentCollected.dependents,
                  targetRoom.id,
                  mergedBss,
                )
                if (!rebuiltParent.ok) {
                  operations.loadJSON(previousGraph)
                  return rebuiltParent.error
                }
                activeZoneId = rebuiltParent.trackedId
                cascadeSummary = {
                  ...rebuiltParent.summary,
                  nestedRooms: rebuiltParent.summary.nestedRooms.filter(
                    (n) => normalizeName(n) !== normalizeName(nextName),
                  ),
                }
                relocatedInFallback = true
              } else {
                const recreated = runScopedHistoryStep(operations, () => {
                  applyRenameSyncIfNeeded()
                  detachCascadeDependentsBeforeRebuild(operations, dependents)
                  const delRes = applyAgentOp(
                    operations,
                    ROOM_OPERATIONS.delete_zone,
                    { zoneId: targetRoom.id, contents: 'keep' },
                    targetFloor.id,
                  )
                  const delConflicts = delRes.conflicts as
                    | Array<{ code: string; message: string }>
                    | undefined
                  if (delConflicts && delConflicts.length > 0) {
                    return { ok: false as const, conflict: delConflicts[0]! }
                  }
                  const createRes = applyAgentOp(
                    operations,
                    createRoom,
                    {
                      levelId: targetFloor.id,
                      name: nextName,
                      polygon: rectToPolygon(targetRect!),
                      wallThickness: DEFAULT_INTERIOR_WALL_THICKNESS_M,
                    },
                    targetFloor.id,
                  )
                  syncLevelWallThicknesses(operations, targetFloor.id, lotBounds)
                  return { ok: true as const, zoneId: createRes.zoneId as AnyNodeId }
                })
                if (!recreated.ok) {
                  operations.loadJSON(previousGraph)
                  return toolError(
                    'invalid_placement',
                    recreated.conflict.message,
                    'Update adjacent rooms or move the room before resizing shared walls.',
                  )
                }
                activeZoneId = recreated.zoneId
              }
            }
          } else {
            const recreated = runScopedHistoryStep(operations, () => {
              applyRenameSyncIfNeeded()
              detachCascadeDependentsBeforeRebuild(operations, dependents)
              const delRes = applyAgentOp(
                operations,
                ROOM_OPERATIONS.delete_zone,
                { zoneId: targetRoom.id, contents: 'keep' },
                targetFloor.id,
              )
              const delConflicts = delRes.conflicts as
                | Array<{ code: string; message: string }>
                | undefined
              if (delConflicts && delConflicts.length > 0) {
                return { ok: false as const, conflict: delConflicts[0]! }
              }
              if (newMezzanine) {
                const hostRoom = findRoomByName(
                  allRooms.filter((r) => r.parentId === targetFloor.id),
                  mergedBss.host_room!,
                )!
                const mezRes = applyAgentOp(
                  operations,
                  ROOM_OPERATIONS.create_mezzanine,
                  { hostZoneId: hostRoom.id, polygon: rectToPolygon(targetRect!) },
                  targetFloor.id,
                )
                const mezConflicts = mezRes.conflicts as
                  | Array<{ code: string; message: string }>
                  | undefined
                if (mezConflicts && mezConflicts.length > 0) {
                  return { ok: false as const, conflict: mezConflicts[0]! }
                }
                const newId = mezRes.zoneId as AnyNodeId
                operations.updateNode(newId, { name: nextName })
                return { ok: true as const, zoneId: newId }
              }
              const createRes = applyAgentOp(
                operations,
                createRoom,
                {
                  levelId: targetFloor.id,
                  name: nextName,
                  polygon: rectToPolygon(targetRect!),
                  ...(newOutdoor
                    ? { outdoor: true }
                    : { wallThickness: DEFAULT_INTERIOR_WALL_THICKNESS_M }),
                },
                targetFloor.id,
              )
              if (!newOutdoor) {
                syncLevelWallThicknesses(operations, targetFloor.id, lotBounds)
              }
              return { ok: true as const, zoneId: createRes.zoneId as AnyNodeId }
            })

            if (!recreated.ok) {
              operations.loadJSON(previousGraph)
              const code =
                recreated.conflict.code === 'too-small' ? 'invalid_size' : 'invalid_placement'
              return toolError(
                code,
                recreated.conflict.message,
                'Adjust the updated bss parameters and try again.',
              )
            }
            activeZoneId = recreated.zoneId
          }

          if (!relocatedInFallback) {
            const postOutcome = runScopedHistoryStep(operations, () => {
              const current = operations.getNode(activeZoneId) as ZoneNode | null
              if (current) {
                operations.updateNode(activeZoneId, {
                  metadata: { ...(current.metadata ?? {}), bss: mergedBss },
                })
              }
              syncLevelOpenSides(operations, targetFloor.id, lotBounds)
              syncRoomSlabThickness(operations, activeZoneId, targetFloor.id)

              return cascadeRelocateNonRoomDependents({
                operations,
                orderedFloors,
                lotBounds,
                dependents,
              })
            })
            if (!postOutcome.ok) {
              operations.loadJSON(previousGraph)
              return postOutcome.error
            }
            cascadeSummary = {
              nestedRooms: [],
              mezzanines: [],
              anchoredRooms: [],
              doors: postOutcome.doors,
              windows: postOutcome.windows,
              stairs: postOutcome.stairs,
              lightWells: postOutcome.lightWells,
              items: postOutcome.items,
            }
          }
        }
      } else {
        runScopedHistoryStep(operations, () => {
          const current = operations.getNode(activeZoneId) as ZoneNode | null
          if (current) {
            operations.updateNode(activeZoneId, {
              metadata: { ...(current.metadata ?? {}), bss: mergedBss },
            })
          }
          syncLevelOpenSides(operations, targetFloor.id, lotBounds)
          syncRoomSlabThickness(operations, activeZoneId, targetFloor.id)
        })
      }
    }
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      const code = error.code === 'invalid_polygon' ? 'invalid_size' : 'invalid_placement'
      return toolError(code, error.message, 'Adjust bss dimensions or placement and try again.')
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_room', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const updatedZone = operations.getNode(activeZoneId) as ZoneNode | null
  const metrics = updatedZone
    ? computeRoomMetrics(updatedZone)
    : {
        width: targetRect ? roundToGrid(targetRect.maxX - targetRect.minX) : 0,
        depth: targetRect ? roundToGrid(targetRect.maxZ - targetRect.minZ) : 0,
        area: 0,
      }
  const finalBss = (updatedZone?.metadata?.bss as BssObject | undefined) ?? mergedBss

  const cascadeLine = cascadeSummary ? formatCascadeUpdatesLine(cascadeSummary) : null
  const lines = [
    `Updated "${nextName}" on ${getFloorLabel(targetFloor)}: ${formatNumber(metrics.width)} x ${formatNumber(metrics.depth)} m (${formatNumber(metrics.area)} m²).`,
    `BSS: ${JSON.stringify(finalBss)}`,
  ]
  if (cascadeLine) {
    lines.push(cascadeLine)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export function registerUpdateRoomTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'update_room',
    {
      title: 'Update room',
      description:
        'Rename an existing room and/or replace its full BSS (Building Style Sheet) configuration (PUT semantics), automatically updating room geometry, walls, and referencing rooms.',
      inputSchema: z.object({
        name: z.string().describe('Current room name (case-insensitive).'),
        new_name: z
          .string()
          .optional()
          .describe('Optional new unique room name (1-120 characters).'),
        bss: BssInputSchema.optional().describe(
          'Full BSS object to replace the room configuration (PUT). Read current BSS via list_rooms, edit it, and send the complete object.',
        ),
      }),
    },
    async (args) => handleUpdateRoom(operations, args),
  )
}
