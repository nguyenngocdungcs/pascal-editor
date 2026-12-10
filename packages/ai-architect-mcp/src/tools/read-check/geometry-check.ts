import {
  area,
  checkOpeningWithinWall,
  containsPoint,
  findOpenWallEnds,
  intersection,
  resolveElevatorServiceLevels,
  rotateXZ,
  segmentsIntersect,
  stairFootprintAABB,
} from '@pascal-app/core'
import { wallResolvedHeight } from '@pascal-app/core/agent-operations'
import {
  type AnyNode,
  type DoorNode,
  type ElevatorNode,
  type FloorOpeningNode,
  type ItemNode,
  isRailingWall,
  type LevelNode,
  type StairNode,
  type WallNode,
  type WindowNode,
  type ZoneNode,
} from '@pascal-app/core/schema'
import { stairSegmentFootprints } from '@pascal-app/core/stair-footprint'
import type { SceneOperations } from '@pascal-app/mcp'
import { normalizeName } from '../../helpers/names'
import { getSiteNode } from '../../helpers/scene'
import {
  DEFAULT_ELEVATOR_SHAFT_WALL_M,
  DEFAULT_INTERIOR_WALL_THICKNESS_M,
  formatNumber,
} from '../../helpers/units'
import { rotationRadToDoorFacing } from '../cross-floor/elevator-bss'
import {
  getElevatorOuterBounds,
  getElevatorOuterPolygon,
  isLightWellNode,
} from '../cross-floor/placement'
import { resolveStairEntryExit } from '../cross-floor/stair-bss'
import {
  getAllFences,
  getAllRoofs,
  getRoofCoveredFloor,
  getRoofWorldBounds,
} from '../exterior/helpers'
import {
  type FloorTarget,
  getFloorDisplayName,
  getFloorLabel,
  getOrderedFloors,
  isAiArchitectRoofFloor,
  resolveFloorTarget,
} from '../floors/helpers'
import {
  isFloorUnderlayItem,
  isWallAttachedAsset,
  itemFootprintPolygon,
  resolveItemPlanAabbInLevel,
} from '../items/bss'
import { resolveItemFloorId } from '../items/helpers'
import {
  computeLotBounds,
  isPlainObject,
  type LotBounds,
  polygonBounds,
  rectToPolygon,
  resolveBssRect,
  validateAndNormalizeBss,
} from '../rooms/bss'

export type GeometryWarningCode =
  | 'room_overlap'
  | 'outside_lot'
  | 'open_wall'
  | 'opening_out_of_bounds'
  | 'opening_overlap'
  | 'cross_floor_outside_lot'
  | 'cross_floor_overlap'
  | 'stair_wall_collision'
  | 'stair_access_blocked'
  | 'elevator_door_blocked'
  | 'elevator_wall_collision'
  | 'item_outside_lot'
  | 'item_overlap'
  | 'item_cross_floor_overlap'
  | 'item_wall_collision'
  | 'fence_outside_lot'
  | 'roof_outside_lot'
  | 'roof_unsupported'

export type GeometryWarning = {
  code: GeometryWarningCode
  floorLabel: string
  message: string
}

const OVERLAP_MIN_AREA_M2 = 0.01
const OUTSIDE_EPSILON_M = 0.01
const WALL_SAMPLE_STEP_M = 0.05
const ACCESS_CLEARANCE_M = 0.6

type SolidWallSegment = {
  a: [number, number]
  b: [number, number]
  halfThickness: number
}

function getSolidWallSubsegments(
  wall: WallNode,
  doorsOnWall: readonly DoorNode[],
): SolidWallSegment[] {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  if (length <= 1e-6) return []

  const ux = dx / length
  const uz = dz / length
  const halfThickness = (wall.thickness ?? DEFAULT_INTERIOR_WALL_THICKNESS_M) / 2

  const doorIntervals = doorsOnWall
    .map((d): [number, number] => [
      Math.max(0, d.position[0] - d.width / 2),
      Math.min(length, d.position[0] + d.width / 2),
    ])
    .filter(([s, e]) => e - s > 1e-3)
    .sort((x, y) => x[0] - y[0])

  const mergedDoors: Array<[number, number]> = []
  for (const [s, e] of doorIntervals) {
    const last = mergedDoors.at(-1)
    if (last && s <= last[1] + 1e-4) {
      last[1] = Math.max(last[1], e)
    } else {
      mergedDoors.push([s, e])
    }
  }

  let cursor = 0
  const spans: Array<[number, number]> = []
  for (const [s, e] of mergedDoors) {
    if (s - cursor > 1e-3) spans.push([cursor, s])
    cursor = Math.max(cursor, e)
  }
  if (length - cursor > 1e-3) spans.push([cursor, length])

  return spans.map(([s, e]) => ({
    a: [wall.start[0] + ux * s, wall.start[1] + uz * s],
    b: [wall.start[0] + ux * e, wall.start[1] + uz * e],
    halfThickness,
  }))
}

function pointInAnyPolygonList(
  pt: readonly [number, number],
  polys: readonly [number, number][][],
): boolean {
  for (const poly of polys) {
    if (poly.length < 3) continue
    const ring = poly.map(([x, z]): [number, number] => [x, z])
    if (containsPoint([{ outer: ring, holes: [] }], [pt[0], pt[1]])) {
      return true
    }
  }
  return false
}

function pointInAnyWalkableRoom(
  pt: readonly [number, number],
  rooms: readonly ZoneNode[],
): boolean {
  for (const room of rooms) {
    if (room.hasFloor === false || room.polygon.length < 3) continue
    if (containsPoint([{ outer: room.polygon, holes: room.holes ?? [] }], [pt[0], pt[1]])) {
      return true
    }
  }
  return false
}

function checkAccessClearance(params: {
  origin: readonly [number, number]
  dir: readonly [number, number]
  clearance: number
  lateralHalfWidth: number
  solidWalls: readonly SolidWallSegment[]
  lotBounds: LotBounds | null
  obstacles: readonly { label: string; polys: [number, number][][] }[]
  floorRooms: readonly ZoneNode[]
  requireRoomFloor: boolean
}): string | null {
  const {
    origin,
    dir,
    clearance,
    lateralHalfWidth,
    solidWalls,
    lotBounds,
    obstacles,
    floorRooms,
    requireRoomFloor,
  } = params

  const perp: [number, number] = [-dir[1], dir[0]]
  const lateralOffsets = lateralHalfWidth > 1e-4 ? [-lateralHalfWidth, 0, lateralHalfWidth] : [0]

  for (const off of lateralOffsets) {
    const rayStart: [number, number] = [origin[0] + perp[0] * off, origin[1] + perp[1] * off]
    const rayEnd: [number, number] = [
      rayStart[0] + dir[0] * clearance,
      rayStart[1] + dir[1] * clearance,
    ]
    for (const wall of solidWalls) {
      if (segmentsIntersect(rayStart, rayEnd, wall.a, wall.b)) {
        return `is blocked by a wall within ${formatNumber(clearance)} m`
      }
      for (const t of [0.1, 0.3, 0.5]) {
        const px = rayStart[0] + dir[0] * (clearance * t)
        const pz = rayStart[1] + dir[1] * (clearance * t)
        if (
          pointToSegmentDistance(px, pz, wall.a[0], wall.a[1], wall.b[0], wall.b[1]) <
          Math.min(wall.halfThickness, 0.04)
        ) {
          return `is blocked by a wall within ${formatNumber(clearance)} m`
        }
      }
    }
  }

  const probeEnd: [number, number] = [
    origin[0] + dir[0] * clearance,
    origin[1] + dir[1] * clearance,
  ]
  if (
    lotBounds &&
    (probeEnd[0] < lotBounds.minX - OUTSIDE_EPSILON_M ||
      probeEnd[0] > lotBounds.maxX + OUTSIDE_EPSILON_M ||
      probeEnd[1] < lotBounds.minZ - OUTSIDE_EPSILON_M ||
      probeEnd[1] > lotBounds.maxZ + OUTSIDE_EPSILON_M)
  ) {
    return `extends outside the lot within ${formatNumber(clearance)} m`
  }

  for (const dist of [0.15, 0.3, 0.45, 0.6]) {
    const pt: [number, number] = [origin[0] + dir[0] * dist, origin[1] + dir[1] * dist]
    for (const obs of obstacles) {
      if (pointInAnyPolygonList(pt, obs.polys)) {
        return `is blocked by ${obs.label} within ${formatNumber(clearance)} m`
      }
    }
  }

  if (requireRoomFloor) {
    const walkable = floorRooms.filter((r) => r.hasFloor !== false && r.polygon.length >= 3)
    if (walkable.length > 0) {
      const inEnd = pointInAnyWalkableRoom(probeEnd, walkable)
      const inBefore = pointInAnyWalkableRoom(
        [origin[0] + dir[0] * (clearance - 0.1), origin[1] + dir[1] * (clearance - 0.1)],
        walkable,
      )
      const inAfter = pointInAnyWalkableRoom(
        [origin[0] + dir[0] * (clearance + 0.1), origin[1] + dir[1] * (clearance + 0.1)],
        walkable,
      )
      if (!inEnd && !(inBefore && inAfter)) {
        return `has no landing floor within ${formatNumber(clearance)} m`
      }
    }
  }

  return null
}

function warningFloorTitle(floor: LevelNode): string {
  return isAiArchitectRoofFloor(floor) ? getFloorDisplayName(floor) : `Floor ${floor.level}`
}

function readSiteBounds(operations: SceneOperations): LotBounds | null {
  const site = getSiteNode(operations)
  const points = site?.polygon?.points
  if (!points || points.length < 3) return null
  const bounds = polygonBounds(points)
  return computeLotBounds(
    Number((bounds.maxX - bounds.minX).toFixed(2)),
    Number((bounds.maxZ - bounds.minZ).toFixed(2)),
  )
}

function pointToRectDistance(point: readonly [number, number], zone: ZoneNode): number {
  const b = polygonBounds(zone.polygon)
  const dx = Math.max(b.minX - point[0], 0, point[0] - b.maxX)
  const dz = Math.max(b.minZ - point[1], 0, point[1] - b.maxZ)
  return Math.hypot(dx, dz)
}

function nearestRoomToPoint(
  point: readonly [number, number],
  rooms: readonly ZoneNode[],
): ZoneNode | null {
  let best: ZoneNode | null = null
  let bestDist = Number.POSITIVE_INFINITY
  for (const room of rooms) {
    const d = pointToRectDistance(point, room)
    if (d < bestDist) {
      bestDist = d
      best = room
    }
  }
  return best
}

function maxOvershootSide(
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  lot: LotBounds,
): { side: 'north' | 'south' | 'east' | 'west'; overshoot: number } | null {
  const candidates: Array<{ side: 'north' | 'south' | 'east' | 'west'; overshoot: number }> = [
    { side: 'north', overshoot: lot.minZ - bounds.minZ },
    { side: 'south', overshoot: bounds.maxZ - lot.maxZ },
    { side: 'west', overshoot: lot.minX - bounds.minX },
    { side: 'east', overshoot: bounds.maxX - lot.maxX },
  ]
  candidates.sort((a, b) => b.overshoot - a.overshoot)
  const top = candidates[0]
  if (!top || top.overshoot <= OUTSIDE_EPSILON_M) return null
  return { side: top.side, overshoot: Number(top.overshoot.toFixed(2)) }
}

function pointToSegmentDistance(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax
  const dz = bz - az
  const lenSq = dx * dx + dz * dz
  if (lenSq <= 1e-12) return Math.hypot(px - ax, pz - az)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq))
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz))
}

function minDistanceToPolygonBoundary(
  point: readonly [number, number],
  ring: readonly [number, number][],
): number {
  let minDist = Number.POSITIVE_INFINITY
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    const d = pointToSegmentDistance(point[0], point[1], a[0], a[1], b[0], b[1])
    if (d < minDist) minDist = d
  }
  return minDist
}

function wallCollidesWithPolygonInterior(
  wall: WallNode,
  polygons: readonly [number, number][][],
  inset: number,
): boolean {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  if (length <= 1e-6) return false
  const steps = Math.max(4, Math.ceil(length / WALL_SAMPLE_STEP_M))

  for (const poly of polygons) {
    if (poly.length < 3) continue
    const ring = poly.map(([x, z]): [number, number] => [x, z])
    const wrapped = [{ outer: ring, holes: [] }]
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const pt: [number, number] = [wall.start[0] + dx * t, wall.start[1] + dz * t]
      if (!containsPoint(wrapped, pt)) continue
      if (minDistanceToPolygonBoundary(pt, ring) > inset) {
        return true
      }
    }
  }
  return false
}

function polygonsOverlapArea(
  polysA: readonly [number, number][][],
  polysB: readonly [number, number][][],
): number {
  let total = 0
  for (const a of polysA) {
    if (a.length < 3) continue
    const ringA = a.map(([x, z]): [number, number] => [x, z])
    for (const b of polysB) {
      if (b.length < 3) continue
      const ringB = b.map(([x, z]): [number, number] => [x, z])
      total += area(intersection({ outer: ringA, holes: [] }, { outer: ringB, holes: [] }))
    }
  }
  return total
}

/**
 * Run all v1–v3 geometry checks on the active project (optionally filtered to a single floor).
 * Returns factual warnings without Pascal IDs.
 */
export function checkDesignGeometry(
  operations: SceneOperations,
  options: { floor?: FloorTarget } = {},
): GeometryWarning[] {
  const orderedFloors = getOrderedFloors(operations)
  const targetFloors =
    options.floor !== undefined
      ? (() => {
          const match = resolveFloorTarget(orderedFloors, options.floor)
          return match ? [match] : []
        })()
      : orderedFloors

  const nodes = operations.getNodes()
  const allRooms = operations.findNodes({ type: 'zone' }) as ZoneNode[]
  const allWalls = operations.findNodes({ type: 'wall' }) as WallNode[]
  const allDoors = operations.findNodes({ type: 'door' }) as DoorNode[]
  const allWindows = operations.findNodes({ type: 'window' }) as WindowNode[]
  const allOpenings: Array<DoorNode | WindowNode> = [...allDoors, ...allWindows]
  const allStairs = operations.findNodes({ type: 'stair' }) as StairNode[]
  const allElevators = operations.findNodes({ type: 'elevator' }) as ElevatorNode[]
  const allFloorOpenings = operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]
  const allItems = operations.findNodes({ type: 'item' }) as ItemNode[]
  const allFences = getAllFences(operations)
  const allRoofs = getAllRoofs(operations)
  const stairById = new Map<string, StairNode>(allStairs.map((s) => [s.id, s]))
  const elevatorServiceMap = new Map<string, LevelNode[]>(
    allElevators.map((e) => [
      e.id,
      resolveElevatorServiceLevels(e, nodes as Record<string, AnyNode>),
    ]),
  )
  const elevatorPolyMap = new Map<string, [number, number][]>(
    allElevators.map((e) => [e.id, getElevatorOuterPolygon(e)]),
  )
  const elevatorBoundsMap = new Map(allElevators.map((e) => [e.id, getElevatorOuterBounds(e)]))
  const lotBounds = readSiteBounds(operations)
  const warnings: GeometryWarning[] = []

  for (const floor of targetFloors) {
    const floorTitle = warningFloorTitle(floor)
    const floorRooms = allRooms.filter((r) => r.parentId === floor.id)
    const floorWalls = allWalls.filter((w) => w.parentId === floor.id && !isRailingWall(w))

    // 1. room_overlap: check polygon intersections on the same floor
    const reportedPairs = new Set<string>()
    for (let i = 0; i < floorRooms.length; i++) {
      for (let j = i + 1; j < floorRooms.length; j++) {
        const a = floorRooms[i]!
        const b = floorRooms[j]!
        if (a.hostZoneId === b.id || b.hostZoneId === a.id) continue
        if (a.polygon.length < 3 || b.polygon.length < 3) continue
        const overlap = area(
          intersection(
            { outer: a.polygon, holes: a.holes ?? [] },
            { outer: b.polygon, holes: b.holes ?? [] },
          ),
        )
        if (overlap > OVERLAP_MIN_AREA_M2) {
          const pairKey = [a.id, b.id].sort().join(':')
          reportedPairs.add(pairKey)
          // Put newer/higher-index room first to match "Bedroom 2 overlaps Kitchen" style
          warnings.push({
            code: 'room_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: "${b.name}" overlaps "${a.name}" by ${formatNumber(Number(overlap.toFixed(2)))} m².`,
          })
        }
      }
    }

    // Also detect overlapping BSS intentions when wall reconciliation split an overlap into
    // an auto-generated room so the two named rooms' polygons no longer directly intersect.
    if (lotBounds) {
      const bssRects = new Map<string, [number, number][]>()
      const nestedParentByRoomId = new Map<string, string>()
      const roomByNormName = new Map<string, ZoneNode>()
      for (const room of floorRooms) {
        roomByNormName.set(normalizeName(room.name), room)
        const rawBss = room.metadata?.bss
        if (!isPlainObject(rawBss)) continue
        const validated = validateAndNormalizeBss(rawBss)
        if (!validated.ok) continue
        if (validated.bss.in) {
          nestedParentByRoomId.set(room.id, normalizeName(validated.bss.in))
        }
        const resolved = resolveBssRect(validated.bss, {
          lotBounds,
          targetFloor: floor,
          orderedFloors,
          allRooms,
          roomName: room.name,
          excludeRoomId: room.id,
        })
        if (resolved.ok) {
          bssRects.set(room.id, rectToPolygon(resolved.resolved.rect))
        }
      }

      const isAncestor = (candidateAncestor: ZoneNode, node: ZoneNode): boolean => {
        const targetName = normalizeName(candidateAncestor.name)
        const visited = new Set<string>([node.id])
        let curr: ZoneNode | undefined = node
        while (curr) {
          const parentName = nestedParentByRoomId.get(curr.id)
          if (!parentName) return false
          if (parentName === targetName) return true
          const parentRoom = roomByNormName.get(parentName)
          if (!parentRoom || visited.has(parentRoom.id)) return false
          visited.add(parentRoom.id)
          curr = parentRoom
        }
        return false
      }
      const isNestedAncestor = (roomA: ZoneNode, roomB: ZoneNode): boolean =>
        isAncestor(roomA, roomB) || isAncestor(roomB, roomA)

      for (let i = 0; i < floorRooms.length; i++) {
        for (let j = i + 1; j < floorRooms.length; j++) {
          const a = floorRooms[i]!
          const b = floorRooms[j]!
          if (a.hostZoneId === b.id || b.hostZoneId === a.id) continue
          if (isNestedAncestor(a, b)) {
            continue
          }
          const pairKey = [a.id, b.id].sort().join(':')
          if (reportedPairs.has(pairKey)) continue
          const polyA = bssRects.get(a.id)
          const polyB = bssRects.get(b.id)
          if (!polyA || !polyB) continue
          const intendedOverlap = area(
            intersection({ outer: polyA, holes: [] }, { outer: polyB, holes: [] }),
          )
          if (intendedOverlap <= OVERLAP_MIN_AREA_M2) continue
          const areaA = area([{ outer: a.polygon, holes: a.holes ?? [] }])
          const areaB = area([{ outer: b.polygon, holes: b.holes ?? [] }])
          const bssAreaA = area([{ outer: polyA, holes: [] }])
          const bssAreaB = area([{ outer: polyB, holes: [] }])
          if (areaA < bssAreaA - OVERLAP_MIN_AREA_M2 || areaB < bssAreaB - OVERLAP_MIN_AREA_M2) {
            reportedPairs.add(pairKey)
            warnings.push({
              code: 'room_overlap',
              floorLabel: floorTitle,
              message: `${floorTitle}: "${b.name}" overlaps "${a.name}" by ${formatNumber(Number(intendedOverlap.toFixed(2)))} m².`,
            })
          }
        }
      }
    }

    // 2. outside_lot: check rooms and walls against lot bounds
    if (lotBounds) {
      const roomOutsideBySide = new Set<string>()
      for (const room of floorRooms) {
        if (room.polygon.length === 0) continue
        const bounds = polygonBounds(room.polygon)
        const outside = maxOvershootSide(bounds, lotBounds)
        if (outside) {
          roomOutsideBySide.add(outside.side)
          warnings.push({
            code: 'outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: "${room.name}" extends ${formatNumber(outside.overshoot)} m past lot ${outside.side} edge.`,
          })
        }
      }

      for (const wall of floorWalls) {
        const halfT = (wall.thickness ?? DEFAULT_INTERIOR_WALL_THICKNESS_M) / 2
        const wallBounds = {
          minX: Math.min(wall.start[0], wall.end[0]) - halfT,
          maxX: Math.max(wall.start[0], wall.end[0]) + halfT,
          minZ: Math.min(wall.start[1], wall.end[1]) - halfT,
          maxZ: Math.max(wall.start[1], wall.end[1]) + halfT,
        }
        const outside = maxOvershootSide(wallBounds, lotBounds)
        if (!outside) continue
        // Avoid duplicate warning when a room already reported extending past that same edge.
        if (roomOutsideBySide.has(outside.side)) continue
        const mid: [number, number] = [
          (wall.start[0] + wall.end[0]) / 2,
          (wall.start[1] + wall.end[1]) / 2,
        ]
        const nearest = nearestRoomToPoint(mid, floorRooms)
        const subject = nearest ? `wall near "${nearest.name}"` : 'a wall'
        warnings.push({
          code: 'outside_lot',
          floorLabel: floorTitle,
          message: `${floorTitle}: ${subject} extends ${formatNumber(outside.overshoot)} m past lot ${outside.side} edge.`,
        })
      }
    }

    // 3. open_wall: detect unclosed wall ends via @pascal-app/core (excluding railing walls)
    const openEnds = findOpenWallEnds(nodes, floor.id).filter(
      (end) => !isRailingWall(nodes[end.wallId as keyof typeof nodes]),
    )
    const openCountByWall = new Map<string, number>()
    for (const end of openEnds) {
      openCountByWall.set(end.wallId, (openCountByWall.get(end.wallId) ?? 0) + 1)
    }

    const reportedOpenPairs = new Set<string>()
    for (const end of openEnds) {
      // Skip completely free-standing walls whose both ends are isolated; report gaps, crossings,
      // parallel near-misses, rejected joins, and one-sided open spurs.
      if (end.reason === 'isolated' && (openCountByWall.get(end.wallId) ?? 0) >= 2) {
        continue
      }
      if (end.candidate?.kind === 'endpoint') {
        const pairKey = [end.wallId, end.candidate.wallId].sort().join(':')
        if (reportedOpenPairs.has(pairKey)) continue
        reportedOpenPairs.add(pairKey)
      }
      const nearest = nearestRoomToPoint(end.point, floorRooms)
      const subject = nearest ? `wall near "${nearest.name}"` : 'a wall'
      const gapSuffix =
        end.gap !== undefined && end.gap > 0.005
          ? ` (gap ${formatNumber(Number(end.gap.toFixed(2)))} m)`
          : ''
      warnings.push({
        code: 'open_wall',
        floorLabel: floorTitle,
        message: `${floorTitle}: ${subject} has an open end${gapSuffix}.`,
      })
    }

    // 4 & 5. opening_out_of_bounds & opening_overlap
    const wallMap = new Map<string, WallNode>(floorWalls.map((w) => [w.id, w]))
    const openingsByWall = new Map<string, Array<DoorNode | WindowNode>>()
    for (const opening of allOpenings) {
      const hostId = opening.parentId ?? opening.wallId
      if (!hostId || !wallMap.has(hostId)) continue
      const list = openingsByWall.get(hostId)
      if (list) list.push(opening)
      else openingsByWall.set(hostId, [opening])
    }

    for (const [wallId, wallOpenings] of openingsByWall) {
      const wall = wallMap.get(wallId)!
      const wallHeight = wallResolvedHeight(nodes, wall)
      const sorted = [...wallOpenings].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))

      for (const opening of sorted) {
        const openingName = opening.name?.trim() ? opening.name : opening.type
        const issues = checkOpeningWithinWall(opening, wall, wallHeight)
        for (const issue of issues) {
          if (issue.kind === 'along_wall') {
            warnings.push({
              code: 'opening_out_of_bounds',
              floorLabel: floorTitle,
              message: `${floorTitle}: "${openingName}" extends outside its wall (spans ${formatNumber(Number(issue.from.toFixed(2)))} to ${formatNumber(Number(issue.to.toFixed(2)))} m on a ${formatNumber(Number(issue.wallLength.toFixed(2)))} m wall).`,
            })
          } else {
            warnings.push({
              code: 'opening_out_of_bounds',
              floorLabel: floorTitle,
              message: `${floorTitle}: "${openingName}" exceeds its wall height (${formatNumber(Number(issue.bottom.toFixed(2)))} to ${formatNumber(Number(issue.top.toFixed(2)))} m on a ${formatNumber(Number(issue.wallHeight.toFixed(2)))} m wall).`,
            })
          }
        }
      }

      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const a = sorted[i]!
          const b = sorted[j]!
          const aLeft = a.position[0] - a.width / 2
          const aRight = a.position[0] + a.width / 2
          const aBottom = a.position[1] - a.height / 2
          const aTop = a.position[1] + a.height / 2
          const bLeft = b.position[0] - b.width / 2
          const bRight = b.position[0] + b.width / 2
          const bBottom = b.position[1] - b.height / 2
          const bTop = b.position[1] + b.height / 2
          if (
            aLeft < bRight - 1e-3 &&
            aRight > bLeft + 1e-3 &&
            aBottom < bTop - 1e-3 &&
            aTop > bBottom + 1e-3
          ) {
            const aName = a.name?.trim() ? a.name : a.type
            const bName = b.name?.trim() ? b.name : b.type
            warnings.push({
              code: 'opening_overlap',
              floorLabel: floorTitle,
              message: `${floorTitle}: "${bName}" overlaps "${aName}" on the same wall.`,
            })
          }
        }
      }
    }

    // 6, 7, 8 (Group 8 v3): cross_floor_outside_lot, cross_floor_overlap, stair_wall_collision
    const floorStairs = allStairs
      .filter((s) => (s.fromLevelId ?? s.parentId) === floor.id)
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    const arrivingStairs = allStairs
      .filter((s) => s.toLevelId === floor.id)
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    const floorElevators = allElevators
      .filter((e) => (elevatorServiceMap.get(e.id) ?? []).some((l) => l.id === floor.id))
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    const floorLightWells = allFloorOpenings
      .filter((o) => o.parentId === floor.id && isLightWellNode(o))
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    const floorStairOpenings = allFloorOpenings
      .filter(
        (o) =>
          o.parentId === floor.id &&
          o.source === 'stair' &&
          o.drawnOn !== 'ceiling' &&
          !isLightWellNode(o),
      )
      .sort((a, b) => a.id.localeCompare(b.id))

    const stairPolysMap = new Map<string, [number, number][][]>()
    for (const stair of allStairs) {
      const segPolys = stairSegmentFootprints(stair, nodes)
      const aabb = stairFootprintAABB(stair, nodes)
      const polys =
        segPolys.length > 0
          ? segPolys
          : aabb
            ? [
                rectToPolygon({
                  minX: aabb.minX,
                  maxX: aabb.maxX,
                  minZ: aabb.minZ,
                  maxZ: aabb.maxZ,
                }),
              ]
            : []
      stairPolysMap.set(stair.id, polys)
    }

    // 6. cross_floor_outside_lot
    if (lotBounds) {
      for (const stair of floorStairs) {
        const aabb = stairFootprintAABB(stair, nodes)
        if (!aabb) continue
        const outside = maxOvershootSide(aabb, lotBounds)
        if (outside) {
          warnings.push({
            code: 'cross_floor_outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: Stair "${stair.name ?? 'Stair'}" extends ${formatNumber(outside.overshoot)} m past the ${outside.side} lot edge.`,
          })
        }
      }
      for (const elevator of floorElevators) {
        const serviceLevels = elevatorServiceMap.get(elevator.id) ?? []
        if (options.floor === undefined && serviceLevels[0]?.id !== floor.id) continue
        const bounds = elevatorBoundsMap.get(elevator.id)
        if (!bounds) continue
        const outside = maxOvershootSide(bounds, lotBounds)
        if (outside) {
          warnings.push({
            code: 'cross_floor_outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: Elevator "${elevator.name ?? 'Elevator'}" extends ${formatNumber(outside.overshoot)} m past the ${outside.side} lot edge.`,
          })
        }
      }
      for (const lw of floorLightWells) {
        if (lw.polygon.length < 3) continue
        const bounds = polygonBounds(lw.polygon)
        const outside = maxOvershootSide(bounds, lotBounds)
        if (outside) {
          warnings.push({
            code: 'cross_floor_outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: Light well "${lw.name ?? 'Light Well'}" extends ${formatNumber(outside.overshoot)} m past the ${outside.side} lot edge.`,
          })
        }
      }
    }

    // 7. cross_floor_overlap
    // Stair vs Stair
    for (let i = 0; i < floorStairs.length; i++) {
      for (let j = i + 1; j < floorStairs.length; j++) {
        const a = floorStairs[i]!
        const b = floorStairs[j]!
        const overlap = polygonsOverlapArea(
          stairPolysMap.get(a.id) ?? [],
          stairPolysMap.get(b.id) ?? [],
        )
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Stair "${b.name ?? 'Stair'}" overlaps stair "${a.name ?? 'Stair'}".`,
          })
        }
      }
    }

    // Light well vs Light well
    for (let i = 0; i < floorLightWells.length; i++) {
      for (let j = i + 1; j < floorLightWells.length; j++) {
        const a = floorLightWells[i]!
        const b = floorLightWells[j]!
        const overlap = polygonsOverlapArea([a.polygon], [b.polygon])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Light well "${b.name ?? 'Light Well'}" overlaps light well "${a.name ?? 'Light Well'}".`,
          })
        }
      }
    }

    // Light well vs Stair (same floor)
    for (const lw of floorLightWells) {
      for (const stair of floorStairs) {
        const overlap = polygonsOverlapArea([lw.polygon], stairPolysMap.get(stair.id) ?? [])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Light well "${lw.name ?? 'Light Well'}" overlaps stair "${stair.name ?? 'Stair'}".`,
          })
        }
      }
      // Light well vs Stair opening (from floor below)
      for (const opening of floorStairOpenings) {
        const overlap = polygonsOverlapArea([lw.polygon], [opening.polygon])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          const ownerName = opening.ownerId
            ? (stairById.get(opening.ownerId)?.name ?? 'Stair')
            : 'Stair'
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Light well "${lw.name ?? 'Light Well'}" overlaps stair opening for "${ownerName}".`,
          })
        }
      }
    }

    // Stair opening vs Stair opening (from floor below, distinct owners)
    for (let i = 0; i < floorStairOpenings.length; i++) {
      for (let j = i + 1; j < floorStairOpenings.length; j++) {
        const a = floorStairOpenings[i]!
        const b = floorStairOpenings[j]!
        if (a.ownerId && a.ownerId === b.ownerId) continue
        const overlap = polygonsOverlapArea([a.polygon], [b.polygon])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          const aName = a.ownerId ? (stairById.get(a.ownerId)?.name ?? 'Stair') : 'Stair'
          const bName = b.ownerId ? (stairById.get(b.ownerId)?.name ?? 'Stair') : 'Stair'
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Stair opening for "${bName}" overlaps stair opening for "${aName}".`,
          })
        }
      }
    }

    // Elevator vs Elevator
    for (let i = 0; i < floorElevators.length; i++) {
      for (let j = i + 1; j < floorElevators.length; j++) {
        const a = floorElevators[i]!
        const b = floorElevators[j]!
        const polyA = elevatorPolyMap.get(a.id)
        const polyB = elevatorPolyMap.get(b.id)
        if (!polyA || !polyB) continue
        const overlap = polygonsOverlapArea([polyA], [polyB])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Elevator "${b.name ?? 'Elevator'}" overlaps elevator "${a.name ?? 'Elevator'}".`,
          })
        }
      }
    }

    // Elevator vs Stair, Stair opening (via segment footprints to allow U-stair center well), and Light well
    for (const elevator of floorElevators) {
      const elevPoly = elevatorPolyMap.get(elevator.id)
      if (!elevPoly) continue
      const elevName = elevator.name ?? 'Elevator'

      for (const stair of floorStairs) {
        const overlap = polygonsOverlapArea([elevPoly], stairPolysMap.get(stair.id) ?? [])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Elevator "${elevName}" overlaps stair "${stair.name ?? 'Stair'}".`,
          })
        }
      }

      for (const opening of floorStairOpenings) {
        const owner = opening.ownerId ? stairById.get(opening.ownerId) : undefined
        const ownerPolys = owner ? (stairPolysMap.get(owner.id) ?? []) : []
        const targetPolys = ownerPolys.length > 0 ? ownerPolys : [opening.polygon]
        const overlap = polygonsOverlapArea([elevPoly], targetPolys)
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Elevator "${elevName}" overlaps stair opening for "${owner?.name ?? 'Stair'}".`,
          })
        }
      }

      for (const lw of floorLightWells) {
        const overlap = polygonsOverlapArea([elevPoly], [lw.polygon])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Elevator "${elevName}" overlaps light well "${lw.name ?? 'Light Well'}".`,
          })
        }
      }
    }

    // 8. stair_wall_collision & elevator_wall_collision
    const floorTag = getFloorLabel(floor)
    for (const stair of floorStairs) {
      const polys = stairPolysMap.get(stair.id) ?? []
      if (polys.length === 0) continue
      const collides = floorWalls.some((wall) => wallCollidesWithPolygonInterior(wall, polys, 0.02))
      if (collides) {
        warnings.push({
          code: 'stair_wall_collision',
          floorLabel: floorTitle,
          message: `${floorTitle}: Stair "${stair.name ?? 'Stair'}" collides with a wall on ${floorTag}.`,
        })
      }
    }

    for (const opening of floorStairOpenings) {
      const owner = opening.ownerId ? stairById.get(opening.ownerId) : undefined
      const ownerName = owner?.name ?? 'Stair'
      const openingInset = Math.max(0.02, (owner?.openingOffset ?? 0.08) + 0.02)
      const collides = floorWalls.some((wall) =>
        wallCollidesWithPolygonInterior(wall, [opening.polygon], openingInset),
      )
      if (collides) {
        warnings.push({
          code: 'stair_wall_collision',
          floorLabel: floorTitle,
          message: `${floorTitle}: Stair opening for "${ownerName}" collides with a wall on ${floorTag}.`,
        })
      }
    }

    for (const elevator of floorElevators) {
      const elevPoly = elevatorPolyMap.get(elevator.id)
      if (!elevPoly) continue
      const collides = floorWalls.some((wall) =>
        wallCollidesWithPolygonInterior(wall, [elevPoly], 0.02),
      )
      if (collides) {
        warnings.push({
          code: 'elevator_wall_collision',
          floorLabel: floorTitle,
          message: `${floorTitle}: Elevator "${elevator.name ?? 'Elevator'}" collides with a wall on ${floorTag}.`,
        })
      }
    }

    // 8b. stair_access_blocked & elevator_door_blocked (0.6 m clearance checks)
    const solidWalls: SolidWallSegment[] = floorWalls.flatMap((wall) => {
      const wallDoors = (openingsByWall.get(wall.id) ?? []).filter(
        (o): o is DoorNode => o.type === 'door',
      )
      return getSolidWallSubsegments(wall, wallDoors)
    })

    const buildObstacles = (excludeStairId?: string, excludeElevatorId?: string) => {
      const obs: Array<{ label: string; polys: [number, number][][] }> = []
      for (const lw of floorLightWells) {
        obs.push({ label: `light well "${lw.name ?? 'Light Well'}"`, polys: [lw.polygon] })
      }
      for (const elev of floorElevators) {
        if (elev.id === excludeElevatorId) continue
        const poly = elevatorPolyMap.get(elev.id)
        if (poly) obs.push({ label: `elevator "${elev.name ?? 'Elevator'}"`, polys: [poly] })
      }
      for (const s of floorStairs) {
        if (s.id === excludeStairId) continue
        const polys = stairPolysMap.get(s.id) ?? []
        if (polys.length > 0) obs.push({ label: `stair "${s.name ?? 'Stair'}"`, polys })
      }
      for (const opening of floorStairOpenings) {
        if (excludeStairId && opening.ownerId === excludeStairId) continue
        const owner = opening.ownerId ? stairById.get(opening.ownerId) : undefined
        const ownerPolys = owner ? (stairPolysMap.get(owner.id) ?? []) : []
        const targetPolys = ownerPolys.length > 0 ? ownerPolys : [opening.polygon]
        obs.push({
          label: `stair opening for "${owner?.name ?? 'Stair'}"`,
          polys: targetPolys,
        })
      }
      return obs
    }

    for (const stair of floorStairs) {
      const access = resolveStairEntryExit(stair, nodes)
      if (!access) continue
      const reason = checkAccessClearance({
        origin: access.entry.point,
        dir: access.entry.outwardVector,
        clearance: ACCESS_CLEARANCE_M,
        lateralHalfWidth: Math.min(0.22, stair.width * 0.25),
        solidWalls,
        lotBounds,
        obstacles: buildObstacles(stair.id),
        floorRooms,
        requireRoomFloor: false,
      })
      if (reason) {
        warnings.push({
          code: 'stair_access_blocked',
          floorLabel: floorTitle,
          message: `${floorTitle}: Stair "${stair.name ?? 'Stair'}" entry (foot, facing ${access.entry.facing}) ${reason}.`,
        })
      }
    }

    for (const stair of arrivingStairs) {
      const access = resolveStairEntryExit(stair, nodes)
      if (!access) continue
      const reason = checkAccessClearance({
        origin: access.exit.point,
        dir: access.exit.outwardVector,
        clearance: ACCESS_CLEARANCE_M,
        lateralHalfWidth: Math.min(0.22, stair.width * 0.25),
        solidWalls,
        lotBounds,
        obstacles: buildObstacles(stair.id),
        floorRooms,
        requireRoomFloor: true,
      })
      if (reason) {
        warnings.push({
          code: 'stair_access_blocked',
          floorLabel: floorTitle,
          message: `${floorTitle}: Stair "${stair.name ?? 'Stair'}" exit (head, facing ${access.exit.facing}) ${reason}.`,
        })
      }
    }

    const isUpperOrRoofFloor = floor.level > 0 || isAiArchitectRoofFloor(floor)
    for (const elevator of floorElevators) {
      if ((elevator.disabledLevelIds ?? []).includes(floor.id)) continue
      const doorFacing = rotationRadToDoorFacing(elevator.rotation ?? 0)
      const [dx, dz] = rotateXZ(0, -1, elevator.rotation ?? 0)
      const wallThickness = Math.max(
        elevator.shaftWallThickness ?? DEFAULT_ELEVATOR_SHAFT_WALL_M,
        0.04,
      )
      const clearD = Math.max(elevator.shaftDepth ?? elevator.depth, elevator.depth, 0.8)
      const outerHalfD = clearD / 2 + wallThickness
      const doorOrigin: [number, number] = [
        elevator.position[0] + dx * outerHalfD,
        elevator.position[2] + dz * outerHalfD,
      ]
      const doorHalfProbe = Math.min(0.22, (elevator.doorWidth ?? 0.95) * 0.25)
      const reason = checkAccessClearance({
        origin: doorOrigin,
        dir: [dx, dz],
        clearance: ACCESS_CLEARANCE_M,
        lateralHalfWidth: doorHalfProbe,
        solidWalls,
        lotBounds,
        obstacles: buildObstacles(undefined, elevator.id),
        floorRooms,
        requireRoomFloor: isUpperOrRoofFloor,
      })
      if (reason) {
        warnings.push({
          code: 'elevator_door_blocked',
          floorLabel: floorTitle,
          message: `${floorTitle}: Elevator "${elevator.name ?? 'Elevator'}" door (facing ${doorFacing}) ${reason}.`,
        })
      }
    }

    // 9, 10, 11 (Group 8 v4): item_outside_lot, item_overlap, item_wall_collision
    const floorItems = allItems
      .filter((item) => resolveItemFloorId(item, nodes) === floor.id)
      .sort((a, b) => (a.name ?? a.asset.name).localeCompare(b.name ?? b.asset.name))

    // 9. item_outside_lot
    if (lotBounds) {
      for (const item of floorItems) {
        if (isWallAttachedAsset(item.asset)) continue
        const aabb = resolveItemPlanAabbInLevel(item, nodes)
        if (!aabb) continue
        const outside = maxOvershootSide(aabb, lotBounds)
        if (outside) {
          const itemName = item.name ?? item.asset.name
          warnings.push({
            code: 'item_outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: Item "${itemName}" extends ${formatNumber(outside.overshoot)} m past the ${outside.side} lot edge.`,
          })
        }
      }
    }

    // 10. item_overlap (floor-standing non-underlay items, ignoring parent-child surface items)
    const floorStandingItems = floorItems.filter(
      (item) => item.parentId === floor.id && !item.asset.attachTo && !isFloorUnderlayItem(item),
    )
    for (let i = 0; i < floorStandingItems.length; i++) {
      for (let j = i + 1; j < floorStandingItems.length; j++) {
        const a = floorStandingItems[i]!
        const b = floorStandingItems[j]!
        if (a.parentId === b.id || b.parentId === a.id) continue
        const overlap = polygonsOverlapArea([itemFootprintPolygon(a)], [itemFootprintPolygon(b)])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          const aName = a.name ?? a.asset.name
          const bName = b.name ?? b.asset.name
          warnings.push({
            code: 'item_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Item "${bName}" overlaps "${aName}".`,
          })
        }
      }
    }

    // 10b. item_cross_floor_overlap (floor-standing non-underlay items vs stairs, stair openings, light wells)
    for (const item of floorStandingItems) {
      const itemPoly = itemFootprintPolygon(item)
      const itemName = item.name ?? item.asset.name
      for (const stair of floorStairs) {
        const overlap = polygonsOverlapArea([itemPoly], stairPolysMap.get(stair.id) ?? [])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'item_cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Item "${itemName}" overlaps stair "${stair.name ?? 'Stair'}".`,
          })
        }
      }
      for (const opening of floorStairOpenings) {
        const overlap = polygonsOverlapArea([itemPoly], [opening.polygon])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          const ownerName = opening.ownerId
            ? (stairById.get(opening.ownerId)?.name ?? 'Stair')
            : 'Stair'
          warnings.push({
            code: 'item_cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Item "${itemName}" overlaps stair opening for "${ownerName}".`,
          })
        }
      }
      for (const lw of floorLightWells) {
        const overlap = polygonsOverlapArea([itemPoly], [lw.polygon])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'item_cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Item "${itemName}" overlaps light well "${lw.name ?? 'Light Well'}".`,
          })
        }
      }
      for (const elev of floorElevators) {
        const elevPoly = elevatorPolyMap.get(elev.id)
        if (!elevPoly) continue
        const overlap = polygonsOverlapArea([itemPoly], [elevPoly])
        if (overlap > OVERLAP_MIN_AREA_M2) {
          warnings.push({
            code: 'item_cross_floor_overlap',
            floorLabel: floorTitle,
            message: `${floorTitle}: Item "${itemName}" overlaps elevator "${elev.name ?? 'Elevator'}".`,
          })
        }
      }
    }

    // 11. item_wall_collision (floor items only, excluding wall-attached)
    const floorCollisionItems = floorItems.filter(
      (item) => item.parentId === floor.id && !item.asset.attachTo,
    )
    for (const item of floorCollisionItems) {
      const poly = itemFootprintPolygon(item)
      const collides = floorWalls.some((wall) =>
        wallCollidesWithPolygonInterior(wall, [poly], 0.02),
      )
      if (collides) {
        const itemName = item.name ?? item.asset.name
        warnings.push({
          code: 'item_wall_collision',
          floorLabel: floorTitle,
          message: `${floorTitle}: Item "${itemName}" collides with a wall on ${floorTag}.`,
        })
      }
    }

    // 12, 13, 14 (Group 8 v5): fence_outside_lot, roof_outside_lot, roof_unsupported
    const floorFences = allFences
      .filter((entry) => entry.node.parentId === floor.id)
      .sort((a, b) => (a.node.name ?? '').localeCompare(b.node.name ?? ''))

    if (lotBounds) {
      for (const entry of floorFences) {
        const fenceBounds = {
          minX: Math.min(entry.node.start[0], entry.node.end[0]),
          maxX: Math.max(entry.node.start[0], entry.node.end[0]),
          minZ: Math.min(entry.node.start[1], entry.node.end[1]),
          maxZ: Math.max(entry.node.start[1], entry.node.end[1]),
        }
        const outside = maxOvershootSide(fenceBounds, lotBounds)
        if (outside) {
          warnings.push({
            code: 'fence_outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: Fence "${entry.node.name ?? 'Fence'}" extends ${formatNumber(outside.overshoot)} m past the ${outside.side} lot edge.`,
          })
        }
      }
    }

    const floorRoofs = allRoofs
      .filter((roof) => getRoofCoveredFloor(roof, operations, orderedFloors)?.id === floor.id)
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))

    for (const roof of floorRoofs) {
      const bounds = getRoofWorldBounds(roof, nodes as Readonly<Record<string, AnyNode>>)
      if (!bounds) continue

      if (lotBounds) {
        const outside = maxOvershootSide(bounds.topBounds, lotBounds)
        if (outside) {
          warnings.push({
            code: 'roof_outside_lot',
            floorLabel: floorTitle,
            message: `${floorTitle}: Roof "${roof.name ?? 'Roof'}" extends ${formatNumber(outside.overshoot)} m past the ${outside.side} lot edge.`,
          })
        }
      }

      const core = bounds.coreBounds
      const eps = 0.05
      const hasRoomUnder = floorRooms.some((room) => {
        if (room.polygon.length < 3) return false
        const rb = polygonBounds(room.polygon)
        return (
          rb.maxX >= core.minX - eps &&
          rb.minX <= core.maxX + eps &&
          rb.maxZ >= core.minZ - eps &&
          rb.minZ <= core.maxZ + eps
        )
      })
      const hasWallUnder = floorWalls.some((wall) => {
        const wMinX = Math.min(wall.start[0], wall.end[0])
        const wMaxX = Math.max(wall.start[0], wall.end[0])
        const wMinZ = Math.min(wall.start[1], wall.end[1])
        const wMaxZ = Math.max(wall.start[1], wall.end[1])
        return (
          wMaxX >= core.minX - eps &&
          wMinX <= core.maxX + eps &&
          wMaxZ >= core.minZ - eps &&
          wMinZ <= core.maxZ + eps
        )
      })
      if (!hasRoomUnder && !hasWallUnder) {
        warnings.push({
          code: 'roof_unsupported',
          floorLabel: floorTitle,
          message: `${floorTitle}: Roof "${roof.name ?? 'Roof'}" has no rooms or walls underneath on ${floorTag}.`,
        })
      }
    }
  }

  return warnings
}

function warningSignature(w: GeometryWarning): string {
  return `${w.code}|${w.message}`
}

export function countNewWarnings(
  before: readonly GeometryWarning[],
  after: readonly GeometryWarning[],
): number {
  const beforeSet = new Set(before.map(warningSignature))
  let added = 0
  for (const w of after) {
    if (!beforeSet.has(warningSignature(w))) added++
  }
  return added
}
