import { createRoom, ROOM_OPERATIONS } from '@pascal-app/core/agent-operations'
import type {
  AnyNode,
  AnyNodeId,
  LevelNode,
  SeparatorNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
import { DEFAULT_INTERIOR_WALL_THICKNESS_M, formatNumber } from '../../helpers/units'
import {
  type CrossFloorRelocateSnapshot,
  getAllLightWells,
  getAllStairs,
  relocateCrossFloorFromBss,
} from '../cross-floor/placement'
import { isWallAttachedAsset, parseItemAgainstString } from '../items/bss'
import {
  getAllItems,
  type ItemRelocateSnapshot,
  relocateItemFromBss,
  resolveItemFloorId,
} from '../items/helpers'
import { type OpeningBssObject, parseOpeningOnString, reconcileOpeningBss } from '../openings/bss'
import {
  getAllOpenings,
  type OpeningRelocateSnapshot,
  relocateOpeningFromBss,
} from '../openings/helpers'
import {
  type BssObject,
  isPlainObject,
  type LotBounds,
  polygonBounds,
  type Rect2D,
  rectToPolygon,
  resolveBssRect,
  validateAndNormalizeBss,
} from './bss'
import {
  applyAgentOp,
  ensureParentSeedClearOfChild,
  findRoomByName,
  getAllProjectRooms,
} from './helpers'

export type DependentRoomEntry = {
  zone: ZoneNode
  relation: 'nested' | 'mezzanine' | 'anchored'
  bss: BssObject
  nextRect: Rect2D
}

export type CollectedRoomDependents = {
  rooms: DependentRoomEntry[]
  roomsToRebuild: DependentRoomEntry[]
  openings: OpeningRelocateSnapshot[]
  crossFloor: CrossFloorRelocateSnapshot[]
  items: ItemRelocateSnapshot[]
}

export type CascadeUpdateSummary = {
  nestedRooms: string[]
  mezzanines: string[]
  anchoredRooms: string[]
  doors: number
  windows: number
  stairs: number
  lightWells: number
  items: number
}

function rectsEqual(a: Rect2D, b: Rect2D, eps = 1e-4): boolean {
  return (
    Math.abs(a.minX - b.minX) <= eps &&
    Math.abs(a.maxX - b.maxX) <= eps &&
    Math.abs(a.minZ - b.minZ) <= eps &&
    Math.abs(a.maxZ - b.maxZ) <= eps
  )
}

function getCrossFloorRoomRefNames(rawBss: Record<string, unknown>): string[] {
  const refs: string[] = []
  for (const key of ['in', 'north_of', 'south_of', 'east_of', 'west_of'] as const) {
    const val = rawBss[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      refs.push(normalizeName(val))
    }
  }
  return refs
}

function getItemDirectRefs(rawBss: Record<string, unknown>): {
  roomNames: string[]
  entityNames: string[]
} {
  const roomNames: string[] = []
  const entityNames: string[] = []
  if (typeof rawBss.in === 'string' && rawBss.in.trim().length > 0) {
    roomNames.push(normalizeName(rawBss.in))
  }
  if (typeof rawBss.against === 'string') {
    const parsed = parseItemAgainstString(rawBss.against)
    if (parsed.ok) {
      roomNames.push(normalizeName(parsed.room))
    }
  }
  for (const key of ['on', 'north_of', 'south_of', 'east_of', 'west_of'] as const) {
    const val = rawBss[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      entityNames.push(normalizeName(val))
    }
  }
  return { roomNames, entityNames }
}

/**
 * Collect all same-floor dependents (nested/mezzanine/anchored rooms, openings,
 * stairs, light wells, and items) in topological order and validate that dependent
 * rooms still fit inside `targetRect`.
 */
export function collectRoomDependents(params: {
  operations: SceneOperations
  rootRoomId: AnyNodeId
  rootRoomName: string
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
  targetRect: Rect2D
  overrideRoomBss?: Map<string, BssObject>
}): { ok: true; dependents: CollectedRoomDependents } | { ok: false; error: ToolErrorResult } {
  const {
    operations,
    rootRoomId,
    rootRoomName,
    targetFloor,
    orderedFloors,
    lotBounds,
    targetRect,
    overrideRoomBss,
  } = params

  const nodes = operations.getNodes() as Readonly<Record<string, AnyNode>>
  const allRooms = getAllProjectRooms(operations)
  const floorRooms = allRooms.filter((r) => r.parentId === targetFloor.id)
  const otherFloorRooms = allRooms.filter((r) => r.parentId !== targetFloor.id)

  // 1. Collect dependent rooms on the same floor in BFS/topological order
  const visitedRoomIds = new Set<string>([rootRoomId])
  const visitedRoomNames = new Set<string>([normalizeName(rootRoomName)])
  const dependentRoomsRaw: Array<{
    zone: ZoneNode
    relation: 'nested' | 'mezzanine' | 'anchored'
    bss: BssObject
  }> = []

  let added = true
  while (added) {
    added = false
    for (const room of floorRooms) {
      if (visitedRoomIds.has(room.id)) continue
      const override = overrideRoomBss?.get(room.id)
      let bss: BssObject | null = override ?? null
      if (!bss) {
        const rawBss = room.metadata?.bss
        if (!isPlainObject(rawBss)) continue
        const validated = validateAndNormalizeBss(rawBss)
        if (!validated.ok) continue
        bss = validated.bss
      }

      let relation: 'nested' | 'mezzanine' | 'anchored' | null = null
      if (typeof bss.in === 'string' && visitedRoomNames.has(normalizeName(bss.in))) {
        relation = 'nested'
      } else if (
        bss.mezzanine === true &&
        typeof bss.host_room === 'string' &&
        visitedRoomNames.has(normalizeName(bss.host_room))
      ) {
        relation = 'mezzanine'
      } else {
        for (const dirKey of ['north_of', 'south_of', 'east_of', 'west_of'] as const) {
          const ref = bss[dirKey]
          if (typeof ref === 'string' && visitedRoomNames.has(normalizeName(ref))) {
            relation = 'anchored'
            break
          }
        }
      }

      if (relation) {
        dependentRoomsRaw.push({ zone: room, relation, bss })
        visitedRoomIds.add(room.id)
        visitedRoomNames.add(normalizeName(room.name))
        added = true
      }
    }
  }

  // Simulate dependent room placements in topological order to fail fast before mutating
  const simulatedFloorRooms = floorRooms.map((r) =>
    r.id === rootRoomId ? { ...r, name: rootRoomName, polygon: rectToPolygon(targetRect) } : r,
  )
  const simIndexById = new Map<string, number>(simulatedFloorRooms.map((r, i) => [r.id, i]))
  const dependentRooms: DependentRoomEntry[] = []

  for (const dep of dependentRoomsRaw) {
    const resolved = resolveBssRect(dep.bss, {
      lotBounds,
      targetFloor,
      orderedFloors,
      allRooms: [...otherFloorRooms, ...simulatedFloorRooms],
      roomName: dep.zone.name,
      excludeRoomId: dep.zone.id,
    })
    if (!resolved.ok) {
      return resolved
    }
    const idx = simIndexById.get(dep.zone.id)
    if (idx !== undefined) {
      simulatedFloorRooms[idx] = {
        ...simulatedFloorRooms[idx]!,
        polygon: rectToPolygon(resolved.resolved.rect),
      }
    }
    dependentRooms.push({
      zone: dep.zone,
      relation: dep.relation,
      bss: dep.bss,
      nextRect: resolved.resolved.rect,
    })
  }

  for (let i = 0; i < dependentRooms.length; i++) {
    for (let j = i + 1; j < dependentRooms.length; j++) {
      const a = dependentRooms[i]!
      const b = dependentRooms[j]!
      if (a.relation !== 'nested' || b.relation !== 'nested') continue
      if (!a.bss.in || !b.bss.in || normalizeName(a.bss.in) !== normalizeName(b.bss.in)) {
        continue
      }
      const overlapW = Math.max(
        0,
        Math.min(a.nextRect.maxX, b.nextRect.maxX) - Math.max(a.nextRect.minX, b.nextRect.minX),
      )
      const overlapD = Math.max(
        0,
        Math.min(a.nextRect.maxZ, b.nextRect.maxZ) - Math.max(a.nextRect.minZ, b.nextRect.minZ),
      )
      if (overlapW * overlapD > 0.01) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${a.zone.name}" overlaps sibling room "${b.zone.name}" inside "${a.bss.in}" by ${formatNumber(Number((overlapW * overlapD).toFixed(2)))} m².`,
            `Reduce room dimensions or adjust alignment inside "${a.bss.in}" so "${a.zone.name}" and "${b.zone.name}" do not overlap.`,
          ),
        }
      }
    }
  }

  const roomsToRebuild = dependentRooms.filter((dep) => {
    if (dep.relation === 'nested' || dep.relation === 'mezzanine') return true
    const currentRect = polygonBounds(dep.zone.polygon)
    return !rectsEqual(currentRect, dep.nextRect)
  })

  const affectedRoomNames = new Set<string>([
    normalizeName(rootRoomName),
    ...roomsToRebuild.map((r) => normalizeName(r.zone.name)),
  ])
  const affectedRoomIds = new Set<string>([rootRoomId, ...roomsToRebuild.map((r) => r.zone.id)])

  // 2. Collect dependent stairs & light wells on the same floor
  const floorStairs = getAllStairs(operations).filter(
    (s) => (s.fromLevelId ?? s.parentId) === targetFloor.id,
  )
  const floorLightWells = getAllLightWells(operations).filter(
    (lw) => lw.parentId === targetFloor.id,
  )

  const crossFloor: CrossFloorRelocateSnapshot[] = []
  const affectedCrossFloorIds = new Set<string>()
  const affectedCrossFloorNames = new Set<string>()

  let cfAdded = true
  while (cfAdded) {
    cfAdded = false
    for (const stair of floorStairs) {
      if (affectedCrossFloorIds.has(stair.id)) continue
      const rawBss = stair.metadata?.bss
      if (!isPlainObject(rawBss)) continue
      const refs = getCrossFloorRoomRefNames(rawBss)
      if (refs.some((r) => affectedRoomNames.has(r) || affectedCrossFloorNames.has(r))) {
        const name = stair.name ?? 'Stair'
        crossFloor.push({
          kind: 'stair',
          id: stair.id,
          name,
          fromLevelId: stair.fromLevelId ?? stair.parentId ?? targetFloor.id,
          toLevelId: stair.toLevelId ?? null,
          bss: rawBss,
        })
        affectedCrossFloorIds.add(stair.id)
        affectedCrossFloorNames.add(normalizeName(name))
        cfAdded = true
      }
    }
    for (const lw of floorLightWells) {
      if (affectedCrossFloorIds.has(lw.id)) continue
      const rawBss = lw.metadata?.bss
      if (!isPlainObject(rawBss)) continue
      const refs = getCrossFloorRoomRefNames(rawBss)
      if (refs.some((r) => affectedRoomNames.has(r) || affectedCrossFloorNames.has(r))) {
        const name = lw.name ?? 'Light Well'
        crossFloor.push({
          kind: 'light_well',
          id: lw.id,
          name,
          floorId: lw.parentId ?? targetFloor.id,
          bss: rawBss,
        })
        affectedCrossFloorIds.add(lw.id)
        affectedCrossFloorNames.add(normalizeName(name))
        cfAdded = true
      }
    }
  }

  // 3. Collect dependent openings on targetFloor
  const levelWalls = operations.findNodes({
    type: 'wall',
    parentId: targetFloor.id,
  }) as WallNode[]
  const levelWallMap = new Map<string, WallNode>(levelWalls.map((w) => [w.id, w]))
  const rebuildWallIds = new Set<string>()
  for (const room of floorRooms) {
    if (!affectedRoomIds.has(room.id)) continue
    for (const wid of room.boundaryWallIds ?? []) {
      rebuildWallIds.add(wid)
    }
  }

  const openings: OpeningRelocateSnapshot[] = []
  for (const opening of getAllOpenings(operations)) {
    const wallId = opening.parentId ?? opening.wallId
    if (!wallId) continue
    const wall = levelWallMap.get(wallId)
    if (!wall) continue

    const rawBss = opening.metadata?.bss
    let matchedByBss = false
    let parsedRoomName: string | null = null
    if (isPlainObject(rawBss) && typeof rawBss.on === 'string') {
      const parsedOn = parseOpeningOnString(rawBss.on)
      if (parsedOn.ok) {
        parsedRoomName = normalizeName(parsedOn.room)
        if (affectedRoomNames.has(parsedRoomName)) {
          matchedByBss = true
        }
      }
    }

    if (matchedByBss) {
      openings.push({
        id: opening.id,
        kind: opening.type,
        name: opening.name,
        bss: rawBss as OpeningBssObject,
      })
      continue
    }

    // Fallback: if opening has no valid BSS and sits on a wall owned solely by affected rooms, reconcile its BSS
    if (!parsedRoomName && rebuildWallIds.has(wall.id)) {
      const reconciled = reconcileOpeningBss(opening, wall, floorRooms)
      const parsedOn = parseOpeningOnString(reconciled.on)
      if (parsedOn.ok && affectedRoomNames.has(normalizeName(parsedOn.room))) {
        openings.push({
          id: opening.id,
          kind: opening.type,
          name: opening.name,
          bss: reconciled,
        })
      }
    }
  }

  // 4. Collect dependent items in topological order (room/crossFloor items first, then `on` / `*_of` child items)
  const floorItems = getAllItems(operations).filter(
    (item) => resolveItemFloorId(item, nodes) === targetFloor.id,
  )
  const items: ItemRelocateSnapshot[] = []
  const collectedItemIds = new Set<string>()
  const collectedItemNames = new Set<string>()

  let itemAdded = true
  while (itemAdded) {
    itemAdded = false
    for (const item of floorItems) {
      if (collectedItemIds.has(item.id)) continue
      const rawBss = item.metadata?.bss
      if (!isPlainObject(rawBss)) continue
      const { roomNames, entityNames } = getItemDirectRefs(rawBss)

      const dependsOnAffected =
        roomNames.some((r) => affectedRoomNames.has(r)) ||
        entityNames.some(
          (e) =>
            affectedRoomNames.has(e) || affectedCrossFloorNames.has(e) || collectedItemNames.has(e),
        )

      if (dependsOnAffected) {
        const itemName = item.name ?? item.asset.name
        items.push({
          id: item.id,
          name: itemName,
          asset: item.asset,
          floorId: targetFloor.id,
          bss: rawBss,
        })
        collectedItemIds.add(item.id)
        collectedItemNames.add(normalizeName(itemName))
        itemAdded = true
      }
    }
  }

  return {
    ok: true,
    dependents: {
      rooms: dependentRooms,
      roomsToRebuild,
      openings,
      crossFloor,
      items,
    },
  }
}

/**
 * Remove a set of zones and all walls/separators belonging exclusively to them
 * (preserving every boundary shared with external rooms on the floor).
 */
export function removeRebuildZonesCleanly(
  operations: SceneOperations,
  floorId: AnyNodeId,
  rebuildZones: readonly ZoneNode[],
): void {
  const rebuildZoneIds = new Set<string>(rebuildZones.map((z) => z.id))
  const floorRooms = getAllProjectRooms(operations).filter((r) => r.parentId === floorId)
  const externalRooms = floorRooms.filter(
    (r) => !rebuildZoneIds.has(r.id) && r.floor?.support !== 'open',
  )

  const protectedWallIds = new Set<string>(externalRooms.flatMap((r) => r.boundaryWallIds ?? []))
  const protectedSepIds = new Set<string>(
    externalRooms.flatMap((r) => r.boundarySeparatorIds ?? []),
  )

  const rebuildWallIds = new Set<string>(rebuildZones.flatMap((r) => r.boundaryWallIds ?? []))
  const rebuildSepIds = new Set<string>(rebuildZones.flatMap((r) => r.boundarySeparatorIds ?? []))

  const deleteIds: AnyNodeId[] = []

  for (const zone of rebuildZones) {
    if (operations.getNode(zone.id)) {
      deleteIds.push(zone.id)
    }
  }

  // Delete walls belonging exclusively to rebuilt zones (never railings or external shared walls)
  const floorWalls = operations.findNodes({ type: 'wall', parentId: floorId }) as WallNode[]
  for (const wall of floorWalls) {
    if (wall.assembly) continue
    if (rebuildWallIds.has(wall.id) && !protectedWallIds.has(wall.id)) {
      deleteIds.push(wall.id)
    }
  }

  // Delete separators belonging exclusively to rebuilt zones
  const floorSeps = operations.findNodes({
    type: 'separator',
    parentId: floorId,
  }) as SeparatorNode[]
  for (const sep of floorSeps) {
    if (rebuildSepIds.has(sep.id) && !protectedSepIds.has(sep.id)) {
      deleteIds.push(sep.id)
    }
  }

  if (deleteIds.length > 0) {
    operations.applyPatch(
      deleteIds.map((id) => ({
        op: 'delete' as const,
        id,
        cascade: true,
      })),
    )
    operations.deriveStructure([floorId])
  }
}

/**
 * Delete snapshotted items and openings before rebuilding walls/rooms so cascade
 * deletion or stale wall attachments don't interfere, then recreate them cleanly.
 */
export function detachCascadeDependentsBeforeRebuild(
  operations: SceneOperations,
  dependents: CollectedRoomDependents,
): void {
  // Delete items in reverse topological order (surface children before parents)
  for (let i = dependents.items.length - 1; i >= 0; i--) {
    const item = dependents.items[i]!
    if (operations.getNode(item.id)) {
      operations.deleteNode(item.id, true)
    }
  }
  for (const opening of dependents.openings) {
    if (operations.getNode(opening.id)) {
      operations.deleteNode(opening.id, true)
    }
  }
}

/**
 * Rebuild dependent rooms (nested/mezzanine/anchored) in topological order after the
 * root room has already been updated/created.
 */
export function rebuildDependentRoomsFromSnapshots(params: {
  operations: SceneOperations
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
  roomsToRebuild: readonly DependentRoomEntry[]
}):
  | {
      ok: true
      rebuiltIds: AnyNodeId[]
      nestedRooms: string[]
      mezzanines: string[]
      anchoredRooms: string[]
    }
  | { ok: false; error: ToolErrorResult } {
  const { operations, targetFloor, orderedFloors, lotBounds, roomsToRebuild } = params
  const rebuiltIds: AnyNodeId[] = []
  const nestedRooms: string[] = []
  const mezzanines: string[] = []
  const anchoredRooms: string[] = []

  for (const dep of roomsToRebuild) {
    const allRooms = getAllProjectRooms(operations)
    const resolved = resolveBssRect(dep.bss, {
      lotBounds,
      targetFloor,
      orderedFloors,
      allRooms,
      roomName: dep.zone.name,
    })
    if (!resolved.ok) return resolved

    const polygon = rectToPolygon(resolved.resolved.rect)
    if (dep.relation === 'mezzanine') {
      const hostRoom = findRoomByName(
        allRooms.filter((r) => r.parentId === targetFloor.id),
        dep.bss.host_room!,
      )
      if (!hostRoom) {
        return {
          ok: false,
          error: toolError(
            'unknown_name',
            `Host room "${dep.bss.host_room}" no longer exists on this floor.`,
            'Ensure the host room exists before resizing.',
          ),
        }
      }
      const res = applyAgentOp(
        operations,
        ROOM_OPERATIONS.create_mezzanine,
        { hostZoneId: hostRoom.id, polygon },
        targetFloor.id,
      )
      const conflicts = res.conflicts as Array<{ code: string; message: string }> | undefined
      if (conflicts && conflicts.length > 0) {
        const code = conflicts[0]!.code === 'too-small' ? 'invalid_size' : 'invalid_placement'
        return {
          ok: false,
          error: toolError(
            code,
            conflicts[0]!.message,
            `Ensure mezzanine "${dep.zone.name}" stays inside "${hostRoom.name}".`,
          ),
        }
      }
      const zoneId = res.zoneId as AnyNodeId
      const created = operations.getNode(zoneId) as ZoneNode | null
      operations.updateNode(zoneId, {
        name: dep.zone.name,
        metadata: { ...(created?.metadata ?? {}), bss: dep.bss },
      })
      rebuiltIds.push(zoneId)
      mezzanines.push(dep.zone.name)
    } else {
      if (dep.bss.in) {
        const parentRoom = findRoomByName(
          allRooms.filter((r) => r.parentId === targetFloor.id),
          dep.bss.in,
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
          name: dep.zone.name,
          polygon,
          ...(dep.bss.outdoor
            ? { outdoor: true }
            : { wallThickness: DEFAULT_INTERIOR_WALL_THICKNESS_M }),
        },
        targetFloor.id,
      )
      const zoneId = res.zoneId as AnyNodeId | undefined
      if (zoneId) {
        const created = operations.getNode(zoneId) as ZoneNode | null
        operations.updateNode(zoneId, {
          metadata: { ...(created?.metadata ?? {}), bss: dep.bss },
        })
        rebuiltIds.push(zoneId)
      }
      if (dep.relation === 'nested') nestedRooms.push(dep.zone.name)
      else anchoredRooms.push(dep.zone.name)
    }
  }

  return { ok: true, rebuiltIds, nestedRooms, mezzanines, anchoredRooms }
}

/**
 * Re-resolve and relocate dependent openings, stairs, light wells, and items after
 * room geometry and open_sides/wall thicknesses are finalized.
 */
export function cascadeRelocateNonRoomDependents(params: {
  operations: SceneOperations
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
  dependents: CollectedRoomDependents
}):
  | {
      ok: true
      doors: number
      windows: number
      stairs: number
      lightWells: number
      items: number
    }
  | { ok: false; error: ToolErrorResult } {
  const { operations, orderedFloors, lotBounds, dependents } = params

  let doors = 0
  let windows = 0
  let stairs = 0
  let lightWells = 0
  let items = 0

  for (const snapshot of dependents.openings) {
    const res = relocateOpeningFromBss({ operations, snapshot })
    if (!res.ok) return res
    if (snapshot.kind === 'door') doors++
    else windows++
  }

  for (const snapshot of dependents.crossFloor) {
    const res = relocateCrossFloorFromBss({
      operations,
      snapshot,
      orderedFloors,
      lotBounds,
    })
    if (!res.ok) return res
    if (!res.skipped) {
      if (snapshot.kind === 'stair') stairs++
      else lightWells++
    }
  }

  // Separate wall-attached items after floor-standing items? No, topological order already
  // keeps surface hosts before surface children; run floor/surface items and wall items cleanly.
  const floorAndSurfaceItems = dependents.items.filter((i) => !isWallAttachedAsset(i.asset))
  const wallItems = dependents.items.filter((i) => isWallAttachedAsset(i.asset))

  for (const snapshot of [...floorAndSurfaceItems, ...wallItems]) {
    const res = relocateItemFromBss({
      operations,
      snapshot,
      orderedFloors,
      lotBounds,
    })
    if (!res.ok) return res
    if (!res.skipped) items++
  }

  return { ok: true, doors, windows, stairs, lightWells, items }
}

export function formatCascadeUpdatesLine(summary: CascadeUpdateSummary): string | null {
  const parts: string[] = []
  if (summary.nestedRooms.length > 0) {
    const names = summary.nestedRooms.map((n) => `"${n}"`).join(', ')
    parts.push(
      `${summary.nestedRooms.length} nested ${summary.nestedRooms.length === 1 ? 'room' : 'rooms'} (${names})`,
    )
  }
  if (summary.mezzanines.length > 0) {
    const names = summary.mezzanines.map((n) => `"${n}"`).join(', ')
    parts.push(
      `${summary.mezzanines.length} ${summary.mezzanines.length === 1 ? 'mezzanine' : 'mezzanines'} (${names})`,
    )
  }
  if (summary.anchoredRooms.length > 0) {
    const names = summary.anchoredRooms.map((n) => `"${n}"`).join(', ')
    parts.push(
      `${summary.anchoredRooms.length} anchored ${summary.anchoredRooms.length === 1 ? 'room' : 'rooms'} (${names})`,
    )
  }
  if (summary.doors > 0) parts.push(`${summary.doors} ${summary.doors === 1 ? 'door' : 'doors'}`)
  if (summary.windows > 0) {
    parts.push(`${summary.windows} ${summary.windows === 1 ? 'window' : 'windows'}`)
  }
  if (summary.stairs > 0) {
    parts.push(`${summary.stairs} ${summary.stairs === 1 ? 'stair' : 'stairs'}`)
  }
  if (summary.lightWells > 0) {
    parts.push(`${summary.lightWells} ${summary.lightWells === 1 ? 'light well' : 'light wells'}`)
  }
  if (summary.items > 0) parts.push(`${summary.items} ${summary.items === 1 ? 'item' : 'items'}`)

  if (parts.length === 0) return null
  return `Cascaded updates: ${parts.join(', ')}.`
}

export function shouldUseCascadeRebuildPath(
  targetRoom: ZoneNode,
  dependents: CollectedRoomDependents,
): boolean {
  return (
    dependents.roomsToRebuild.length > 0 ||
    targetRoom.polygon.length > 4 ||
    (targetRoom.holes?.length ?? 0) > 0 ||
    (targetRoom.floor?.support !== 'open' && (targetRoom.boundarySeparatorIds?.length ?? 0) > 0)
  )
}

export function isRoomGeometryChanged(params: {
  targetRoom: ZoneNode
  targetRect: Rect2D
  mergedBss: BssObject
  roomsById: ReadonlyMap<string, ZoneNode>
}): boolean {
  const { targetRoom, targetRect, mergedBss, roomsById } = params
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
  return (
    !rectsEqual(oldRect, targetRect) ||
    oldOutdoor !== newOutdoor ||
    oldMezzanine !== newMezzanine ||
    !sameHost
  )
}
