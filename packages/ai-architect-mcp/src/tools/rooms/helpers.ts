import {
  area,
  containsPoint,
  difference,
  planWallDivisions,
  planWallInsertion,
  planWallMerge,
  polygonInteriorPoint,
  setRoomFloorConstruction,
  syncAutoElevatorOpenings,
  type WallTopologyChanges,
} from '@pascal-app/core'
import {
  type AgentHostRuntime,
  type AgentOperation,
  applyAgentOutcome,
  type SceneChanges,
  writeCollections,
} from '@pascal-app/core/agent-operations'
import {
  type AnyNode,
  type AnyNodeId,
  generateId,
  type LevelNode,
  SeparatorNode,
  WallNode,
  type ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { readLotSummary } from '../../helpers/scene'
import {
  DEFAULT_EXTERIOR_WALL_THICKNESS_M,
  DEFAULT_INTERIOR_WALL_THICKNESS_M,
  DEFAULT_SLAB_THICKNESS_M,
  ROOM_MAX_NAME_LENGTH,
  roundToGrid,
} from '../../helpers/units'
import {
  type BssDirection,
  type BssObject,
  computeLotBounds,
  getRoomEnvelopeBounds,
  isPlainObject,
  type LotBounds,
  polygonBounds,
  type Rect2D,
  resolveBssRect,
  synthesizeFallbackBss,
  validateAndNormalizeBss,
} from './bss'

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

function toPatches(changes: SceneChanges): Patch[] {
  return [
    ...(changes.materials ?? []).map((material) => ({ op: 'upsert_material' as const, material })),
    ...(changes.create ?? []).map(({ node, parentId }) => ({
      op: 'create' as const,
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    ...(changes.update ?? []).map(({ id, data }) => ({
      op: 'update' as const,
      id: id as AnyNodeId,
      data,
    })),
    ...(changes.delete ?? []).map((id) => ({
      op: 'delete' as const,
      id: id as AnyNodeId,
      cascade: true,
    })),
  ]
}

/**
 * Run `work` inside the isolated scene scope and a single undo history step.
 */
export function runScopedHistoryStep<T>(operations: SceneOperations, work: () => T): T {
  const runScoped = operations.runInScene
    ? operations.runInScene.bind(operations)
    : <R>(fn: () => R) => fn()

  return runScoped(() => operations.runAsSingleHistoryStep(work))
}

/**
 * Execute a `@pascal-app/core/agent-operations` operation through `SceneOperations`.
 * Call inside `runScopedHistoryStep`.
 */
export function applyAgentOp<TInput>(
  operations: SceneOperations,
  operation: AgentOperation<TInput>,
  input: TInput,
  activeLevelId?: string | null,
): Record<string, unknown> {
  const runtime: AgentHostRuntime = {
    getNodes: () => operations.getNodes(),
    applyChanges: (changes) => {
      const patches = toPatches(changes)
      if (patches.length > 0) {
        operations.applyPatch(patches)
      }
      if (changes.collections && Object.keys(changes.collections).length > 0) {
        operations.setCollections(
          writeCollections(operations.getCollections(), changes.collections),
        )
      }
    },
    reconcile: () => {
      operations.deriveStructure()
    },
  }

  const nodes = operations.getNodes()
  const outcome = operation(nodes, input, { activeLevelId: activeLevelId ?? null })
  return applyAgentOutcome(outcome, runtime)
}

export function validateRoomName(
  rawName: string,
): { ok: true; name: string } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawName.trim()
  if (trimmed.length < 1 || trimmed.length > ROOM_MAX_NAME_LENGTH) {
    return {
      ok: false,
      error: toolError(
        'invalid_name',
        `Room name must be between 1 and ${ROOM_MAX_NAME_LENGTH} characters.`,
        `Provide a non-empty room name with at most ${ROOM_MAX_NAME_LENGTH} characters.`,
      ),
    }
  }
  return { ok: true, name: trimmed }
}

export function getAllProjectRooms(operations: SceneOperations): ZoneNode[] {
  return (operations.findNodes({ type: 'zone' }) as ZoneNode[]).filter(
    (zone) => zone.spaceRole === 'room' || zone.spaceRole === undefined,
  )
}

export function findRoomByName(rooms: readonly ZoneNode[], rawName: string): ZoneNode | undefined {
  const key = normalizeName(rawName)
  return rooms.find((room) => normalizeName(room.name) === key)
}

export function suggestDuplicateRoomName(rooms: readonly ZoneNode[], rawName: string): string {
  const used = new Set(rooms.map((r) => normalizeName(r.name)))
  const baseMatch = /^(.*?)\s+(\d+)$/.exec(rawName.trim())
  const base = baseMatch ? baseMatch[1]! : rawName.trim()
  let n = baseMatch ? Number(baseMatch[2]) + 1 : 2
  while (used.has(normalizeName(`${base} ${n}`))) {
    n++
  }
  return `${base} ${n}`
}

export function unknownRoomError(rooms: readonly ZoneNode[], query: string): ToolErrorResult {
  const names = rooms.map((r) => r.name)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available rooms: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No rooms exist yet. Call create_room first.'
  return toolError('unknown_name', `No room has the name "${query}".`, fix)
}

export function readLotBoundsForRooms(operations: SceneOperations): LotBounds {
  const summary = readLotSummary(operations)
  if (summary) {
    return computeLotBounds(summary.width, summary.depth)
  }
  return computeLotBounds(30, 30)
}

function isOnLine(a: number, b: number, target: number): boolean {
  return Math.abs(a - target) < 1e-3 && Math.abs(b - target) < 1e-3
}

/**
 * Ensure walls lying on the lot boundary have `0.2 m` exterior thickness and interior walls
 * have `0.1 m` thickness, then re-derive level slabs/ceilings.
 */
export function syncLevelWallThicknesses(
  operations: SceneOperations,
  levelId: AnyNodeId,
  lotBounds: LotBounds,
): void {
  const walls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
  let updated = false
  for (const wall of walls) {
    if (wall.assembly) continue
    const onBoundary =
      isOnLine(wall.start[0], wall.end[0], lotBounds.innerMinX) ||
      isOnLine(wall.start[0], wall.end[0], lotBounds.innerMaxX) ||
      isOnLine(wall.start[1], wall.end[1], lotBounds.innerMinZ) ||
      isOnLine(wall.start[1], wall.end[1], lotBounds.innerMaxZ)
    const desired = onBoundary
      ? DEFAULT_EXTERIOR_WALL_THICKNESS_M
      : DEFAULT_INTERIOR_WALL_THICKNESS_M
    if (wall.thickness !== desired) {
      operations.updateNode(wall.id, { thickness: desired })
      updated = true
    }
  }
  if (updated) {
    operations.deriveStructure([levelId])
  }
}

type Axis = 'H' | 'V'
type Interval = readonly [number, number]

const AXIS_EPS = 1e-3
const LINE_MATCH_EPS = 1e-2
const MIN_WALL_OR_SEP_M = 0.05 - 1e-4

function lineBucketKey(axis: Axis, coord: number): string {
  return `${axis}:${Math.round(coord * 100)}`
}

function mergeIntervals(intervals: readonly Interval[]): [number, number][] {
  const sorted = intervals
    .filter(([a, b]) => b - a > AXIS_EPS)
    .map(([a, b]): [number, number] => [a, b])
    .sort((x, y) => x[0] - y[0])
  const merged: [number, number][] = []
  for (const [a, b] of sorted) {
    const last = merged.at(-1)
    if (last && a <= last[1] + AXIS_EPS) {
      last[1] = Math.max(last[1], b)
    } else {
      merged.push([a, b])
    }
  }
  return merged
}

function intersectIntervals(
  aList: readonly Interval[],
  bList: readonly Interval[],
): [number, number][] {
  const out: [number, number][] = []
  for (const [a0, a1] of aList) {
    for (const [b0, b1] of bList) {
      const lo = Math.max(a0, b0)
      const hi = Math.min(a1, b1)
      if (hi - lo > AXIS_EPS) out.push([lo, hi])
    }
  }
  return mergeIntervals(out)
}

function subtractIntervals(
  baseList: readonly Interval[],
  removeList: readonly Interval[],
  minLen = AXIS_EPS,
): [number, number][] {
  let current = baseList.map(([a, b]): [number, number] => [a, b])
  for (const [r0, r1] of removeList) {
    const next: [number, number][] = []
    for (const [a, b] of current) {
      if (r1 <= a + AXIS_EPS || r0 >= b - AXIS_EPS) {
        next.push([a, b])
        continue
      }
      if (r0 - a > minLen) next.push([a, r0])
      if (b - r1 > minLen) next.push([r1, b])
    }
    current = next
  }
  return current.filter(([a, b]) => b - a > minLen)
}

function classifyAxisSegment(
  start: readonly [number, number],
  end: readonly [number, number],
): {
  axis: Axis
  coord: number
  min: number
  max: number
  startAlong: number
  endAlong: number
} | null {
  if (Math.abs(start[1] - end[1]) <= AXIS_EPS && Math.abs(start[0] - end[0]) > AXIS_EPS) {
    return {
      axis: 'H',
      coord: Number(((start[1] + end[1]) / 2).toFixed(4)),
      min: Math.min(start[0], end[0]),
      max: Math.max(start[0], end[0]),
      startAlong: start[0],
      endAlong: end[0],
    }
  }
  if (Math.abs(start[0] - end[0]) <= AXIS_EPS && Math.abs(start[1] - end[1]) > AXIS_EPS) {
    return {
      axis: 'V',
      coord: Number(((start[0] + end[0]) / 2).toFixed(4)),
      min: Math.min(start[1], end[1]),
      max: Math.max(start[1], end[1]),
      startAlong: start[1],
      endAlong: end[1],
    }
  }
  return null
}

function axisEndpoints(
  axis: Axis,
  coord: number,
  min: number,
  max: number,
): [[number, number], [number, number]] {
  const a = Number(min.toFixed(4))
  const b = Number(max.toFixed(4))
  const c = Number(coord.toFixed(4))
  return axis === 'H'
    ? [
        [a, c],
        [b, c],
      ]
    : [
        [c, a],
        [c, b],
      ]
}

function topologyChangesToPatches(changes: WallTopologyChanges): Patch[] {
  return [
    ...changes.create.map(({ node, parentId }) => ({
      op: 'create' as const,
      node,
      parentId: (parentId ?? node.parentId) as AnyNodeId | undefined,
    })),
    ...changes.update.map(({ id, data }) => ({
      op: 'update' as const,
      id: id as AnyNodeId,
      data,
    })),
    ...changes.delete.map((id) => ({
      op: 'delete' as const,
      id: id as AnyNodeId,
      cascade: true,
    })),
  ]
}

function applyTopologyToScratch(
  nodes: Record<AnyNodeId, AnyNode>,
  changes: WallTopologyChanges,
): Record<AnyNodeId, AnyNode> {
  const next: Record<AnyNodeId, AnyNode> = { ...nodes }
  for (const id of changes.delete) delete next[id]
  for (const { node, parentId } of changes.create) {
    next[node.id] = { ...node, parentId: parentId ?? node.parentId } as AnyNode
  }
  for (const { id, data } of changes.update) {
    if (next[id]) next[id] = { ...next[id], ...data } as AnyNode
  }
  return next
}

function addLineSegment(
  map: Map<string, { axis: Axis; coord: number; intervals: [number, number][] }>,
  axis: Axis,
  coord: number,
  min: number,
  max: number,
): void {
  if (max - min <= AXIS_EPS) return
  const key = lineBucketKey(axis, coord)
  const entry = map.get(key)
  if (entry) {
    entry.intervals.push([min, max])
  } else {
    map.set(key, { axis, coord, intervals: [[min, max]] })
  }
}

function getLineIntervals(
  map: ReadonlyMap<string, { axis: Axis; coord: number; intervals: [number, number][] }>,
  axis: Axis,
  coord: number,
): [number, number][] {
  const entry = map.get(lineBucketKey(axis, coord))
  if (!entry || Math.abs(entry.coord - coord) > LINE_MATCH_EPS) return []
  return entry.intervals
}

export type PolygonEdgeSegment = {
  axis: Axis
  coord: number
  min: number
  max: number
  side: BssDirection
  isHole: boolean
}

const EDGE_PROBE_EPS = 0.01

/**
 * Extract axis-aligned boundary segments of a room polygon (and optionally its holes),
 * tagged with which cardinal side of the room each segment borders.
 */
export function extractRoomPolygonEdges(
  zone: ZoneNode,
  options: { includeHoles?: boolean } = {},
): PolygonEdgeSegment[] {
  if (zone.polygon.length < 3) return []
  const poly = [
    {
      outer: zone.polygon as [number, number][],
      holes: (zone.holes ?? []) as [number, number][][],
    },
  ]

  const grouped = new Map<
    string,
    { axis: Axis; coord: number; side: BssDirection; isHole: boolean; intervals: Interval[] }
  >()

  const scanRing = (ring: readonly [number, number][], isHole: boolean) => {
    if (ring.length < 3) return
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!
      const b = ring[(i + 1) % ring.length]!
      const seg = classifyAxisSegment(a, b)
      if (!seg) continue

      let side: BssDirection | null = null
      if (seg.axis === 'H') {
        const mx = (seg.min + seg.max) / 2
        const southIn = containsPoint(poly, [mx, seg.coord + EDGE_PROBE_EPS])
        const northIn = containsPoint(poly, [mx, seg.coord - EDGE_PROBE_EPS])
        if (southIn && !northIn) side = 'north'
        else if (northIn && !southIn) side = 'south'
      } else {
        const mz = (seg.min + seg.max) / 2
        const eastIn = containsPoint(poly, [seg.coord + EDGE_PROBE_EPS, mz])
        const westIn = containsPoint(poly, [seg.coord - EDGE_PROBE_EPS, mz])
        if (eastIn && !westIn) side = 'west'
        else if (westIn && !eastIn) side = 'east'
      }
      if (!side) continue

      const key = `${seg.axis}:${Math.round(seg.coord * 100)}:${side}:${isHole ? 1 : 0}`
      const existing = grouped.get(key)
      if (existing) {
        existing.intervals.push([seg.min, seg.max])
      } else {
        grouped.set(key, {
          axis: seg.axis,
          coord: seg.coord,
          side,
          isHole,
          intervals: [[seg.min, seg.max]],
        })
      }
    }
  }

  scanRing(zone.polygon, false)
  if (options.includeHoles && zone.holes) {
    for (const hole of zone.holes) {
      scanRing(hole, true)
    }
  }

  const result: PolygonEdgeSegment[] = []
  for (const entry of grouped.values()) {
    for (const [min, max] of mergeIntervals(entry.intervals)) {
      result.push({
        axis: entry.axis,
        coord: entry.coord,
        min,
        max,
        side: entry.side,
        isHole: entry.isHole,
      })
    }
  }
  return result
}

function tryMergeCollinearNeighbors(
  operations: SceneOperations,
  levelId: AnyNodeId,
  seedWallIds: readonly AnyNodeId[],
): boolean {
  let mergedAny = false
  for (const seedId of seedWallIds) {
    let currentId: AnyNodeId | null = seedId
    while (currentId) {
      const current = operations.getNode(currentId)
      if (current?.type !== 'wall' || current.parentId !== levelId) break
      const currentSeg = classifyAxisSegment(current.start, current.end)
      if (!currentSeg) break
      const walls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
      const candidate = walls.find((w) => {
        if (w.id === current.id || Math.abs(w.curveOffset ?? 0) > AXIS_EPS) return false
        const seg = classifyAxisSegment(w.start, w.end)
        if (
          !seg ||
          seg.axis !== currentSeg.axis ||
          Math.abs(seg.coord - currentSeg.coord) > LINE_MATCH_EPS
        ) {
          return false
        }
        return (
          Math.abs(seg.max - currentSeg.min) <= AXIS_EPS ||
          Math.abs(seg.min - currentSeg.max) <= AXIS_EPS
        )
      })
      if (!candidate) break
      try {
        const plan = planWallMerge(operations.getNodes(), [candidate.id, current.id])
        const patches = topologyChangesToPatches(plan.changes)
        if (patches.length === 0) break
        operations.applyPatch(patches)
        mergedAny = true
        currentId = plan.wallId
      } catch {
        break
      }
    }
  }
  return mergedAny
}

/**
 * Reconcile `open_sides` on a floor:
 * - Convert wall segments matching any room's `open_sides` (splitting longer walls) into `SeparatorNode`s.
 * - Restore `WallNode`s where a `SeparatorNode` borders an indoor room and no adjacent room declares it open.
 * - Re-derive room structure and wall thicknesses when changes occur.
 */
export function syncLevelOpenSides(
  operations: SceneOperations,
  levelId: AnyNodeId,
  lotBounds: LotBounds,
): void {
  const levelRooms = (
    operations.findNodes({ type: 'zone', parentId: levelId }) as ZoneNode[]
  ).filter(
    (z) => (z.spaceRole === 'room' || z.spaceRole === undefined) && z.floor?.support !== 'open',
  )

  const desiredOpenMap = new Map<
    string,
    { axis: Axis; coord: number; intervals: [number, number][] }
  >()
  const indoorEdgeMap = new Map<
    string,
    { axis: Axis; coord: number; intervals: [number, number][] }
  >()

  const levelRoomsByName = new Map<string, ZoneNode>(
    levelRooms.map((r) => [normalizeName(r.name), r]),
  )

  for (const room of levelRooms) {
    if (room.polygon.length < 3) continue
    const outerEdges = extractRoomPolygonEdges(room, { includeHoles: false })
    const allEdges = extractRoomPolygonEdges(room, { includeHoles: true })

    const rawBss = room.metadata?.bss
    if (isPlainObject(rawBss) && Array.isArray(rawBss.open_sides)) {
      for (const rawDir of rawBss.open_sides) {
        if (typeof rawDir !== 'string') continue
        const dir = rawDir.trim().toLowerCase()
        if (dir === 'north' || dir === 'south' || dir === 'east' || dir === 'west') {
          const matching = outerEdges.filter((e) => e.side === dir)
          if (matching.length === 0) continue
          const targetCoord =
            dir === 'north' || dir === 'west'
              ? Math.min(...matching.map((e) => e.coord))
              : Math.max(...matching.map((e) => e.coord))
          for (const edge of matching) {
            if (Math.abs(edge.coord - targetCoord) <= LINE_MATCH_EPS) {
              addLineSegment(desiredOpenMap, edge.axis, edge.coord, edge.min, edge.max)
            }
          }
        }
      }
    }
    if (isPlainObject(rawBss) && Array.isArray(rawBss.open_to)) {
      for (const rawTarget of rawBss.open_to) {
        if (typeof rawTarget !== 'string') continue
        const targetRoom = levelRoomsByName.get(normalizeName(rawTarget))
        if (!targetRoom || targetRoom.id === room.id || targetRoom.polygon.length < 3) continue
        const targetEdges = extractRoomPolygonEdges(targetRoom, { includeHoles: true })
        for (const rEdge of allEdges) {
          for (const tEdge of targetEdges) {
            if (rEdge.axis !== tEdge.axis || Math.abs(rEdge.coord - tEdge.coord) > LINE_MATCH_EPS) {
              continue
            }
            const lo = Math.max(rEdge.min, tEdge.min)
            const hi = Math.min(rEdge.max, tEdge.max)
            if (hi - lo > MIN_WALL_OR_SEP_M) {
              addLineSegment(desiredOpenMap, rEdge.axis, rEdge.coord, lo, hi)
            }
          }
        }
      }
    }
    if (room.hasCeiling !== false) {
      for (const edge of allEdges) {
        addLineSegment(indoorEdgeMap, edge.axis, edge.coord, edge.min, edge.max)
      }
    }
  }

  for (const entry of desiredOpenMap.values()) {
    entry.intervals = mergeIntervals(entry.intervals)
  }
  for (const entry of indoorEdgeMap.values()) {
    entry.intervals = mergeIntervals(entry.intervals)
  }

  let changed = false
  const insertedWallIds: AnyNodeId[] = []

  // 1. Restore walls for separators touching indoor room edges that are no longer declared open.
  const initialSeparators = operations.findNodes({
    type: 'separator',
    parentId: levelId,
  }) as SeparatorNode[]
  for (const sep of initialSeparators) {
    const seg = classifyAxisSegment(sep.start, sep.end)
    if (!seg) continue
    const indoorOnLine = getLineIntervals(indoorEdgeMap, seg.axis, seg.coord)
    if (indoorOnLine.length === 0) continue
    const desiredOnLine = getLineIntervals(desiredOpenMap, seg.axis, seg.coord)
    const indoorTouched = intersectIntervals([[seg.min, seg.max]], indoorOnLine)
    const toRestore = subtractIntervals(indoorTouched, desiredOnLine, MIN_WALL_OR_SEP_M)
    if (toRestore.length === 0) continue

    const keptSep = subtractIntervals([[seg.min, seg.max]], toRestore, MIN_WALL_OR_SEP_M)
    const sepPatches: Patch[] = []
    if (keptSep.length === 0) {
      sepPatches.push({ op: 'delete', id: sep.id, cascade: true })
    } else {
      const [firstStart, firstEnd] = axisEndpoints(
        seg.axis,
        seg.coord,
        keptSep[0]![0],
        keptSep[0]![1],
      )
      sepPatches.push({
        op: 'update',
        id: sep.id,
        data: { start: firstStart, end: firstEnd },
      })
      for (const [kMin, kMax] of keptSep.slice(1)) {
        const [sStart, sEnd] = axisEndpoints(seg.axis, seg.coord, kMin, kMax)
        sepPatches.push({
          op: 'create',
          parentId: levelId,
          node: SeparatorNode.parse({
            id: generateId('separator'),
            parentId: levelId,
            start: sStart,
            end: sEnd,
          }),
        })
      }
    }

    const currentWalls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
    const wallSpansOnLine = currentWalls
      .filter((w) => Math.abs(w.curveOffset ?? 0) <= AXIS_EPS)
      .map((w) => classifyAxisSegment(w.start, w.end))
      .filter(
        (wSeg): wSeg is NonNullable<ReturnType<typeof classifyAxisSegment>> =>
          wSeg !== null &&
          wSeg.axis === seg.axis &&
          Math.abs(wSeg.coord - seg.coord) <= LINE_MATCH_EPS,
      )
      .map((wSeg): Interval => [wSeg.min, wSeg.max])

    const uncoveredRestore = subtractIntervals(toRestore, wallSpansOnLine, MIN_WALL_OR_SEP_M)
    const onLotBoundary =
      seg.axis === 'V'
        ? isOnLine(seg.coord, seg.coord, lotBounds.innerMinX) ||
          isOnLine(seg.coord, seg.coord, lotBounds.innerMaxX)
        : isOnLine(seg.coord, seg.coord, lotBounds.innerMinZ) ||
          isOnLine(seg.coord, seg.coord, lotBounds.innerMaxZ)
    const thickness = onLotBoundary
      ? DEFAULT_EXTERIOR_WALL_THICKNESS_M
      : DEFAULT_INTERIOR_WALL_THICKNESS_M

    // Plan wall insertions first and apply them in the SAME patch as separator removal/trimming
    // so Pascal's reconciler never sees an unenclosed gap between rooms.
    let scratch = { ...operations.getNodes() }
    const wallPatches: Patch[] = []
    for (const [rMin, rMax] of uncoveredRestore) {
      const [start, end] = axisEndpoints(seg.axis, seg.coord, rMin, rMax)
      const insertion = planWallInsertion(scratch, {
        levelId,
        start,
        end,
        joinRadius: 0.001,
        wallDefaults: { thickness },
        mintId: () => generateId('wall'),
      })
      if (insertion.ok) {
        wallPatches.push(...topologyChangesToPatches(insertion.plan.changes))
        scratch = applyTopologyToScratch(scratch, insertion.plan.changes)
        for (const inserted of insertion.plan.insertedWalls) {
          insertedWallIds.push(inserted.id)
        }
      }
    }

    const combinedPatches = [...wallPatches, ...sepPatches]
    if (combinedPatches.length > 0) {
      operations.applyPatch(combinedPatches)
      changed = true
    }
  }

  if (insertedWallIds.length > 0) {
    syncLevelWallThicknesses(operations, levelId, lotBounds)
    tryMergeCollinearNeighbors(operations, levelId, insertedWallIds)
  }

  // 2. Convert wall segments along desiredOpenMap into invisible SeparatorNodes (splitting longer walls).
  const currentWalls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
  for (const wall of currentWalls) {
    if (Math.abs(wall.curveOffset ?? 0) > AXIS_EPS) continue
    const seg = classifyAxisSegment(wall.start, wall.end)
    if (!seg) continue
    const desiredOnLine = getLineIntervals(desiredOpenMap, seg.axis, seg.coord)
    if (desiredOnLine.length === 0) continue

    const rawOpened = intersectIntervals([[seg.min, seg.max]], desiredOnLine)
    if (rawOpened.length === 0) continue

    const keptIntervals = subtractIntervals([[seg.min, seg.max]], rawOpened, MIN_WALL_OR_SEP_M)
    const openedIntervals = subtractIntervals([[seg.min, seg.max]], keptIntervals)
    if (openedIntervals.length === 0) continue

    const existingSeps = (
      operations.findNodes({ type: 'separator', parentId: levelId }) as SeparatorNode[]
    )
      .map((s) => classifyAxisSegment(s.start, s.end))
      .filter(
        (sSeg): sSeg is NonNullable<ReturnType<typeof classifyAxisSegment>> =>
          sSeg !== null &&
          sSeg.axis === seg.axis &&
          Math.abs(sSeg.coord - seg.coord) <= LINE_MATCH_EPS,
      )
      .map((sSeg): Interval => [sSeg.min, sSeg.max])

    const sepsToCreate = subtractIntervals(openedIntervals, existingSeps, MIN_WALL_OR_SEP_M).map(
      ([oMin, oMax]): Patch => {
        const [start, end] = axisEndpoints(seg.axis, seg.coord, oMin, oMax)
        return {
          op: 'create',
          parentId: levelId,
          node: SeparatorNode.parse({
            id: generateId('separator'),
            parentId: levelId,
            start,
            end,
          }),
        }
      },
    )

    if (keptIntervals.length === 0) {
      operations.applyPatch([...sepsToCreate, { op: 'delete', id: wall.id, cascade: true }])
      changed = true
      continue
    }

    const wallLength = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
    const isForward = seg.startAlong <= seg.endAlong
    const cutDistances = [
      ...new Set(
        keptIntervals
          .flatMap(([kMin, kMax]) => [
            isForward ? kMin - seg.min : seg.max - kMax,
            isForward ? kMax - seg.min : seg.max - kMin,
          ])
          .map((d) => Number(d.toFixed(4))),
      ),
    ]
      .filter((d) => d >= 0.05 - 1e-4 && d <= wallLength - (0.05 - 1e-4))
      .sort((a, b) => a - b)

    if (cutDistances.length > 0) {
      try {
        const division = planWallDivisions(operations.getNodes(), wall.id, cutDistances)
        const divPatches = topologyChangesToPatches(division.changes)
        if (divPatches.length > 0) {
          operations.applyPatch(divPatches)
        }
        const candidateIds: AnyNodeId[] = [
          wall.id,
          ...division.changes.create.map(({ node }) => node.id),
        ]
        const deletePatches: Patch[] = []
        for (const id of candidateIds) {
          const piece = operations.getNode(id)
          if (piece?.type !== 'wall') continue
          const pieceSeg = classifyAxisSegment(piece.start, piece.end)
          if (!pieceSeg) continue
          const mid = (pieceSeg.min + pieceSeg.max) / 2
          const isOpened = openedIntervals.some(
            ([oMin, oMax]) => mid >= oMin - 1e-4 && mid <= oMax + 1e-4,
          )
          if (isOpened) {
            deletePatches.push({ op: 'delete', id: piece.id, cascade: true })
          }
        }
        operations.applyPatch([...sepsToCreate, ...deletePatches])
        changed = true
        continue
      } catch {
        // Fallback if a hosted opening prevents clean division: replace the wall with kept slices + separators.
      }
    }

    const fallbackCreates: Patch[] = keptIntervals.map(([kMin, kMax]) => {
      const [start, end] = axisEndpoints(seg.axis, seg.coord, kMin, kMax)
      return {
        op: 'create',
        parentId: levelId,
        node: WallNode.parse({
          id: generateId('wall'),
          parentId: levelId,
          start,
          end,
          thickness: wall.thickness,
          height: wall.height,
          justification: wall.justification,
        }),
      }
    })
    operations.applyPatch([
      ...fallbackCreates,
      ...sepsToCreate,
      { op: 'delete', id: wall.id, cascade: true },
    ])
    changed = true
  }

  // 3. Ensure every desired open segment is covered by either a separator or (none, should be separator).
  const finalWalls = operations.findNodes({ type: 'wall', parentId: levelId }) as WallNode[]
  const finalSeps = operations.findNodes({
    type: 'separator',
    parentId: levelId,
  }) as SeparatorNode[]
  const extraSepPatches: Patch[] = []
  for (const desired of desiredOpenMap.values()) {
    const covered: Interval[] = []
    for (const boundary of [...finalWalls, ...finalSeps]) {
      if (boundary.type === 'wall' && Math.abs(boundary.curveOffset ?? 0) > AXIS_EPS) continue
      const bSeg = classifyAxisSegment(boundary.start, boundary.end)
      if (
        !bSeg ||
        bSeg.axis !== desired.axis ||
        Math.abs(bSeg.coord - desired.coord) > LINE_MATCH_EPS
      ) {
        continue
      }
      covered.push([bSeg.min, bSeg.max])
    }
    const missing = subtractIntervals(desired.intervals, covered, MIN_WALL_OR_SEP_M)
    for (const [mMin, mMax] of missing) {
      const [start, end] = axisEndpoints(desired.axis, desired.coord, mMin, mMax)
      extraSepPatches.push({
        op: 'create',
        parentId: levelId,
        node: SeparatorNode.parse({
          id: generateId('separator'),
          parentId: levelId,
          start,
          end,
        }),
      })
    }
  }
  if (extraSepPatches.length > 0) {
    operations.applyPatch(extraSepPatches)
    changed = true
  }

  if (changed) {
    syncLevelWallThicknesses(operations, levelId, lotBounds)
    operations.deriveStructure([levelId])
  }
}

/**
 * Sync `holes` and `holeMetadata` on slabs and ceilings for all elevators in the project.
 * Must be called inside a `runScopedHistoryStep` transaction.
 */
export function applyElevatorOpeningSync(operations: SceneOperations): void {
  const updates = syncAutoElevatorOpenings(operations.getNodes() as Record<string, AnyNode>)
  if (updates.length === 0) return
  operations.applyPatch(
    updates.map(({ id, data }) => ({
      op: 'update' as const,
      id,
      data,
    })),
  )
}

/**
 * Apply the MCP default slab thickness (`0.15 m`) to a room's floor construction
 * via Pascal's `setRoomFloorConstruction` (or `zone.floor.thickness` for mezzanines).
 */
export function syncRoomSlabThickness(
  operations: SceneOperations,
  zoneId: AnyNodeId,
  levelId: AnyNodeId,
  thickness: number = DEFAULT_SLAB_THICKNESS_M,
): void {
  const zone = operations.getNode(zoneId) as ZoneNode | null
  if (!zone) {
    applyElevatorOpeningSync(operations)
    return
  }

  if (zone.floor?.support === 'open') {
    if (zone.floor.thickness !== thickness) {
      operations.updateNode(zoneId, {
        floor: { ...zone.floor, thickness },
      })
      operations.deriveStructure([levelId])
    }
    applyElevatorOpeningSync(operations)
    return
  }

  const plan = setRoomFloorConstruction(operations.getNodes(), {
    zoneId,
    patch: { thickness },
  })
  if (plan.conflicts && plan.conflicts.length > 0) {
    applyElevatorOpeningSync(operations)
    return
  }
  const patches: Patch[] = plan.changes.map((c) =>
    c.op === 'create'
      ? {
          op: 'create' as const,
          node: c.node,
          parentId: (c.node.parentId ?? undefined) as AnyNodeId | undefined,
        }
      : c.op === 'delete'
        ? { op: 'delete' as const, id: c.id as AnyNodeId, cascade: true }
        : { op: 'update' as const, id: c.id as AnyNodeId, data: c.data },
  )
  if (patches.length > 0) {
    operations.applyPatch(patches)
    operations.deriveStructure([levelId])
  }
  applyElevatorOpeningSync(operations)
}

export function sortRoomsSpatial(rooms: readonly ZoneNode[]): ZoneNode[] {
  return [...rooms].sort((a, b) => {
    const ba = polygonBounds(a.polygon)
    const bb = polygonBounds(b.polygon)
    const az = (ba.minZ + ba.maxZ) / 2
    const bz = (bb.minZ + bb.maxZ) / 2
    // South (+z) first -> North (-z) later
    if (Math.abs(bz - az) > 1e-3) return bz - az
    const ax = (ba.minX + ba.maxX) / 2
    const bx = (bb.minX + bb.maxX) / 2
    // West (-x) first -> East (+x) later
    if (Math.abs(ax - bx) > 1e-3) return ax - bx
    return a.name.localeCompare(b.name)
  })
}

export function computeRoomMetrics(zone: ZoneNode): {
  bounds: Rect2D
  width: number
  depth: number
  area: number
} {
  const bounds = polygonBounds(zone.polygon)
  const width = roundToGrid(bounds.maxX - bounds.minX)
  const depth = roundToGrid(bounds.maxZ - bounds.minZ)
  const rawArea =
    zone.polygon.length >= 3
      ? area([
          {
            outer: zone.polygon as [number, number][],
            holes: (zone.holes ?? []) as [number, number][][],
          },
        ])
      : width * depth
  const areaVal = Number(rawArea.toFixed(2))
  return { bounds, width, depth, area: areaVal }
}

/**
 * When nesting a child room inside `parentRoom`, ensure `parentRoom.seed` lies
 * inside the remaining parent area (outside `childPolygon`) so Pascal Core's
 * reconciler keeps `parentRoom` on the outer/L-shaped/holed face rather than
 * matching it onto the inner child face.
 */
export function ensureParentSeedClearOfChild(
  operations: SceneOperations,
  parentRoom: ZoneNode,
  childPolygon: readonly [number, number][],
): void {
  if (parentRoom.polygon.length < 3 || childPolygon.length < 3) return
  const remaining = difference(
    [
      {
        outer: parentRoom.polygon as [number, number][],
        holes: (parentRoom.holes ?? []) as [number, number][][],
      },
    ],
    [
      {
        outer: childPolygon as [number, number][],
        holes: [],
      },
    ],
  )
  if (remaining.length === 0) return

  const currentSeed = parentRoom.seed
  if (currentSeed && containsPoint(remaining, [currentSeed[0], currentSeed[1]])) {
    return
  }

  let bestPiece = remaining[0]!
  let bestArea = area([bestPiece])
  for (const piece of remaining.slice(1)) {
    const pieceArea = area([piece])
    if (pieceArea > bestArea) {
      bestArea = pieceArea
      bestPiece = piece
    }
  }
  const nextSeed = polygonInteriorPoint({
    polygon: bestPiece.outer,
    holes: bestPiece.holes,
  })
  operations.updateNode(parentRoom.id, { seed: nextSeed })
}

function rectsMatch(a: Rect2D, b: Rect2D, tolerance = 0.02): boolean {
  return (
    Math.abs(a.minX - b.minX) <= tolerance &&
    Math.abs(a.maxX - b.maxX) <= tolerance &&
    Math.abs(a.minZ - b.minZ) <= tolerance &&
    Math.abs(a.maxZ - b.maxZ) <= tolerance
  )
}

/**
 * Read `ZoneNode.metadata.bss` and reconcile it with actual scene geometry.
 * If missing, invalid, referencing a deleted anchor, or drifted from actual polygon bounds,
 * falls back to `{ width, depth, at }` computed from the room's real geometry.
 */
export function reconcileRoomBss(
  zone: ZoneNode,
  targetFloor: LevelNode,
  orderedFloors: readonly LevelNode[],
  allRooms: readonly ZoneNode[],
  lotBounds: LotBounds,
  roomsById: ReadonlyMap<string, ZoneNode>,
): BssObject {
  const rawBss = zone.metadata?.bss
  if (!isPlainObject(rawBss)) {
    return synthesizeFallbackBss(zone, lotBounds, roomsById)
  }
  const validated = validateAndNormalizeBss(rawBss)
  if (!validated.ok) {
    return synthesizeFallbackBss(zone, lotBounds, roomsById)
  }
  const resolved = resolveBssRect(validated.bss, {
    lotBounds,
    targetFloor,
    orderedFloors,
    allRooms,
    roomName: zone.name,
    excludeRoomId: zone.id,
  })
  if (!resolved.ok) {
    return synthesizeFallbackBss(zone, lotBounds, roomsById)
  }
  const floorRooms = allRooms.filter((r) => r.parentId === targetFloor.id)
  const actual = getRoomEnvelopeBounds(zone, floorRooms)
  if (!rectsMatch(actual, resolved.resolved.rect)) {
    return synthesizeFallbackBss(zone, lotBounds, roomsById)
  }
  return validated.bss
}
