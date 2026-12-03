import {
  type AgentHostRuntime,
  type AgentOperation,
  applyAgentOutcome,
  polygonArea,
  type SceneChanges,
  writeCollections,
} from '@pascal-app/core/agent-operations'
import type { AnyNodeId, LevelNode, WallNode, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { readLotSummary } from '../../helpers/scene'
import {
  DEFAULT_EXTERIOR_WALL_THICKNESS_M,
  DEFAULT_INTERIOR_WALL_THICKNESS_M,
  ROOM_MAX_NAME_LENGTH,
  roundToGrid,
} from '../../helpers/units'
import {
  type BssObject,
  computeLotBounds,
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
  const rawArea = zone.polygon.length >= 3 ? polygonArea(zone.polygon) : width * depth
  const area = Number(rawArea.toFixed(2))
  return { bounds, width, depth, area }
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
    excludeRoomId: zone.id,
  })
  if (!resolved.ok) {
    return synthesizeFallbackBss(zone, lotBounds, roomsById)
  }
  const actual = polygonBounds(zone.polygon)
  if (!rectsMatch(actual, resolved.resolved.rect)) {
    return synthesizeFallbackBss(zone, lotBounds, roomsById)
  }
  return validated.bss
}
