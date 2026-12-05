import { area, checkOpeningWithinWall, findOpenWallEnds, intersection } from '@pascal-app/core'
import { wallResolvedHeight } from '@pascal-app/core/agent-operations'
import type { DoorNode, LevelNode, WallNode, WindowNode, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { getSiteNode } from '../../helpers/scene'
import { DEFAULT_INTERIOR_WALL_THICKNESS_M, formatNumber } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorDisplayName,
  getOrderedFloors,
  isAiArchitectRoofFloor,
  resolveFloorTarget,
} from '../floors/helpers'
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

export type GeometryWarning = {
  code: GeometryWarningCode
  floorLabel: string
  message: string
}

const OVERLAP_MIN_AREA_M2 = 0.01
const OUTSIDE_EPSILON_M = 0.01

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

/**
 * Run all v1 geometry checks (`room_overlap`, `outside_lot`, `open_wall`) on the active project
 * (optionally filtered to a single floor). Returns factual warnings without Pascal IDs.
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
  const lotBounds = readSiteBounds(operations)
  const warnings: GeometryWarning[] = []

  for (const floor of targetFloors) {
    const floorTitle = warningFloorTitle(floor)
    const floorRooms = allRooms.filter((r) => r.parentId === floor.id)
    const floorWalls = allWalls.filter((w) => w.parentId === floor.id)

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
      for (const room of floorRooms) {
        const rawBss = room.metadata?.bss
        if (!isPlainObject(rawBss)) continue
        const validated = validateAndNormalizeBss(rawBss)
        if (!validated.ok) continue
        const resolved = resolveBssRect(validated.bss, {
          lotBounds,
          targetFloor: floor,
          orderedFloors,
          allRooms,
          excludeRoomId: room.id,
        })
        if (resolved.ok) {
          bssRects.set(room.id, rectToPolygon(resolved.resolved.rect))
        }
      }

      for (let i = 0; i < floorRooms.length; i++) {
        for (let j = i + 1; j < floorRooms.length; j++) {
          const a = floorRooms[i]!
          const b = floorRooms[j]!
          if (a.hostZoneId === b.id || b.hostZoneId === a.id) continue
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

    // 3. open_wall: detect unclosed wall ends via @pascal-app/core
    const openEnds = findOpenWallEnds(nodes, floor.id)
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
