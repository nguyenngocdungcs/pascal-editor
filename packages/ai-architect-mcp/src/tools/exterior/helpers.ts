import { coveredStoreyId } from '@pascal-app/core'
import {
  type AnyNode,
  type FenceNode,
  getRoofSegmentVisibleTopBounds,
  isRailingWall,
  type LevelNode,
  type RoofNode,
  type RoofSegmentNode,
  type WallNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
import { ROOM_MAX_NAME_LENGTH } from '../../helpers/units'
import { getAllLightWells, getAllStairs } from '../cross-floor/placement'
import { getOrderedFloors } from '../floors/helpers'
import { getAllItems } from '../items/helpers'
import { isPlainObject, type Rect2D } from '../rooms/bss'
import { getAllProjectRooms } from '../rooms/helpers'

const PASCAL_ID_RE =
  /\b(?:level|site|bldg|zone|wall|door|win|slab|ceil|item|stair|fop|sep|roof|rseg|fence-gate|fence-opening|fence|mat)_[A-Za-z0-9_-]+\b/gi

export function sanitizePascalIds(text: string): string {
  return text.replace(PASCAL_ID_RE, 'target')
}

export type FenceEntry =
  | { kind: 'fence'; node: FenceNode }
  | { kind: 'railing'; node: WallNode }
  | { kind: 'wall'; node: WallNode }

export function isSolidFenceWall(node: AnyNode | undefined): boolean {
  return node?.type === 'wall' && !isRailingWall(node) && node.metadata?.aiArchitectKind === 'fence'
}

export function isFenceWall(node: AnyNode | undefined): boolean {
  return node?.type === 'wall' && (isRailingWall(node) || isSolidFenceWall(node))
}

export function getAllRoofs(operations: SceneOperations): RoofNode[] {
  return operations.findNodes({ type: 'roof' }) as RoofNode[]
}

export function getAllFences(operations: SceneOperations): FenceEntry[] {
  const fences = operations.findNodes({ type: 'fence' }) as FenceNode[]
  const allWalls = operations.findNodes({ type: 'wall' }) as WallNode[]
  const railingWalls = allWalls.filter(isRailingWall)
  const solidFenceWalls = allWalls.filter(isSolidFenceWall)
  return [
    ...fences.map((node): FenceEntry => ({ kind: 'fence', node })),
    ...railingWalls.map((node): FenceEntry => ({ kind: 'railing', node })),
    ...solidFenceWalls.map((node): FenceEntry => ({ kind: 'wall', node })),
  ]
}

export type ProjectNamedEntry = {
  id: string
  kind: string
  name: string
}

export function collectProjectNamedEntries(
  operations: SceneOperations,
  excludeNodeId?: string,
): ProjectNamedEntry[] {
  const entries: ProjectNamedEntry[] = []

  for (const room of getAllProjectRooms(operations)) {
    if (room.id !== excludeNodeId) {
      entries.push({ id: room.id, kind: 'room', name: room.name })
    }
  }
  for (const stair of getAllStairs(operations)) {
    if (stair.id !== excludeNodeId && stair.name) {
      entries.push({ id: stair.id, kind: 'stair', name: stair.name })
    }
  }
  for (const lw of getAllLightWells(operations)) {
    if (lw.id !== excludeNodeId && lw.name) {
      entries.push({ id: lw.id, kind: 'light well', name: lw.name })
    }
  }
  for (const item of getAllItems(operations)) {
    if (item.id !== excludeNodeId && item.name) {
      entries.push({ id: item.id, kind: 'item', name: item.name })
    }
  }
  for (const roof of getAllRoofs(operations)) {
    if (roof.id !== excludeNodeId && roof.name) {
      entries.push({ id: roof.id, kind: 'roof', name: roof.name })
    }
  }
  for (const fence of getAllFences(operations)) {
    if (fence.node.id !== excludeNodeId && fence.node.name) {
      entries.push({ id: fence.node.id, kind: 'fence', name: fence.node.name })
    }
  }

  return entries
}

export function validateExteriorName(
  rawName: string,
  kindLabel: 'Roof' | 'Fence',
): { ok: true; name: string } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawName.trim()
  if (trimmed.length < 1 || trimmed.length > ROOM_MAX_NAME_LENGTH) {
    return {
      ok: false,
      error: toolError(
        'invalid_name',
        `${kindLabel} name must be between 1 and ${ROOM_MAX_NAME_LENGTH} characters.`,
        `Provide a non-empty name with at most ${ROOM_MAX_NAME_LENGTH} characters.`,
      ),
    }
  }
  return { ok: true, name: trimmed }
}

export function findExteriorDuplicateName(
  operations: SceneOperations,
  candidateName: string,
  excludeNodeId?: string,
): ProjectNamedEntry | null {
  const key = normalizeName(candidateName)
  for (const entry of collectProjectNamedEntries(operations, excludeNodeId)) {
    if (normalizeName(entry.name) === key) {
      return entry
    }
  }
  return null
}

export function suggestUniqueExteriorName(
  operations: SceneOperations,
  rawName: string,
  excludeNodeId?: string,
): string {
  const used = new Set(
    collectProjectNamedEntries(operations, excludeNodeId).map((e) => normalizeName(e.name)),
  )
  const baseMatch = /^(.*?)\s+(\d+)$/.exec(rawName.trim())
  const base = baseMatch ? baseMatch[1]! : rawName.trim()
  let n = baseMatch ? Number(baseMatch[2]) + 1 : 2
  while (used.has(normalizeName(`${base} ${n}`))) {
    n++
  }
  return `${base} ${n}`
}

export function generateDefaultExteriorName(
  operations: SceneOperations,
  prefix: 'Roof' | 'Fence',
): string {
  const used = new Set(collectProjectNamedEntries(operations).map((e) => normalizeName(e.name)))
  let n = 1
  while (used.has(normalizeName(`${prefix} ${n}`))) {
    n++
  }
  return `${prefix} ${n}`
}

export function normalizeLibraryMaterialRef(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('library:') || trimmed.startsWith('scene:')) {
    return trimmed
  }
  return `library:${trimmed}`
}

export function stripLibraryPrefix(ref: string): string {
  return ref.startsWith('library:') ? ref.slice('library:'.length) : ref
}

const ROOF_REF_KEYS = ['over', 'north_of', 'south_of', 'east_of', 'west_of'] as const

/**
 * Sync renamed rooms or light wells into `RoofNode.metadata.bss` (`over`, `*_of`)
 * and `FenceNode` / `WallNode(railing)` `metadata.bss` (`on`).
 */
export function syncRenamedEntityInExteriorBss(
  operations: SceneOperations,
  oldName: string,
  newName: string,
): number {
  const oldKey = normalizeName(oldName)
  if (oldKey === normalizeName(newName)) return 0
  let updatedCount = 0

  for (const roof of getAllRoofs(operations)) {
    const rawBss = roof.metadata?.bss
    if (!isPlainObject(rawBss)) continue
    let changed = false
    const nextBss: Record<string, unknown> = { ...rawBss }
    for (const key of ROOF_REF_KEYS) {
      const val = nextBss[key]
      if (typeof val === 'string' && normalizeName(val) === oldKey) {
        nextBss[key] = newName
        changed = true
      }
    }
    if (changed) {
      operations.updateNode(roof.id, {
        metadata: { ...roof.metadata, bss: nextBss },
      })
      updatedCount++
    }
  }

  for (const entry of getAllFences(operations)) {
    const rawBss = entry.node.metadata?.bss
    if (!isPlainObject(rawBss) || typeof rawBss.on !== 'string') continue
    const slashIdx = rawBss.on.lastIndexOf('/')
    if (slashIdx <= 0) continue
    const refRoom = rawBss.on.slice(0, slashIdx).trim()
    const rawSide = rawBss.on.slice(slashIdx + 1).trim()
    if (normalizeName(refRoom) === oldKey) {
      const nextBss = { ...rawBss, on: `${newName} / ${rawSide}` }
      operations.updateNode(entry.node.id, {
        metadata: { ...entry.node.metadata, bss: nextBss },
      })
      updatedCount++
    }
  }

  return updatedCount
}

/**
 * Resolve which visible floor a `RoofNode` covers.
 */
export function getRoofCoveredFloor(
  roof: RoofNode,
  operations: SceneOperations,
  orderedFloors: readonly LevelNode[] = getOrderedFloors(operations),
): LevelNode | null {
  const storedId = roof.metadata?.coveredFloorId
  if (typeof storedId === 'string') {
    const match = orderedFloors.find((f) => f.id === storedId)
    if (match) return match
  }

  const nodes = operations.getNodes()
  const storeyId = coveredStoreyId(nodes, roof)
  if (storeyId) {
    const match = orderedFloors.find((f) => f.id === storeyId)
    if (match) return match
  }

  // Fallback: if parentId is a visible floor (not topmost container), use the floor directly below it
  if (roof.parentId) {
    const idx = orderedFloors.findIndex((f) => f.id === roof.parentId)
    if (idx > 0) return orderedFloors[idx - 1]!
    if (idx === 0) return orderedFloors[0]!
  }

  return orderedFloors.at(-1) ?? null
}

/**
 * Compute world-space 2D bounds of a `RoofNode` both without overhang (`coreBounds`)
 * and with overhang (`topBounds`).
 */
export function getRoofWorldBounds(
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
): { coreBounds: Rect2D; topBounds: Rect2D } | null {
  const segments = roof.children
    .map((id) => nodes[id])
    .filter((node): node is RoofSegmentNode => node?.type === 'roof-segment')
  if (segments.length === 0) return null

  const cos = Math.cos(roof.rotation)
  const sin = Math.sin(roof.rotation)
  const toWorld = (lx: number, lz: number): [number, number] => [
    roof.position[0] + lx * cos + lz * sin,
    roof.position[2] - lx * sin + lz * cos,
  ]

  let cMinX = Number.POSITIVE_INFINITY
  let cMaxX = Number.NEGATIVE_INFINITY
  let cMinZ = Number.POSITIVE_INFINITY
  let cMaxZ = Number.NEGATIVE_INFINITY

  let tMinX = Number.POSITIVE_INFINITY
  let tMaxX = Number.NEGATIVE_INFINITY
  let tMinZ = Number.POSITIVE_INFINITY
  let tMaxZ = Number.NEGATIVE_INFINITY

  for (const seg of segments) {
    const sc = Math.cos(seg.rotation)
    const ss = Math.sin(seg.rotation)
    const segToRoof = (sx: number, sz: number): [number, number] => [
      seg.position[0] + sx * sc + sz * ss,
      seg.position[2] - sx * ss + sz * sc,
    ]

    const hw = seg.width / 2
    const hd = seg.depth / 2
    for (const [sx, sz] of [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ] as const) {
      const [rx, rz] = segToRoof(sx, sz)
      const [wx, wz] = toWorld(rx, rz)
      if (wx < cMinX) cMinX = wx
      if (wx > cMaxX) cMaxX = wx
      if (wz < cMinZ) cMinZ = wz
      if (wz > cMaxZ) cMaxZ = wz
    }

    const vis = getRoofSegmentVisibleTopBounds(seg)
    for (const [sx, sz] of [
      [vis.minX, vis.minZ],
      [vis.maxX, vis.minZ],
      [vis.maxX, vis.maxZ],
      [vis.minX, vis.maxZ],
    ] as const) {
      const [rx, rz] = segToRoof(sx, sz)
      const [wx, wz] = toWorld(rx, rz)
      if (wx < tMinX) tMinX = wx
      if (wx > tMaxX) tMaxX = wx
      if (wz < tMinZ) tMinZ = wz
      if (wz > tMaxZ) tMaxZ = wz
    }
  }

  return {
    coreBounds: { minX: cMinX, maxX: cMaxX, minZ: cMinZ, maxZ: cMaxZ },
    topBounds: { minX: tMinX, maxX: tMaxX, minZ: tMinZ, maxZ: tMaxZ },
  }
}
