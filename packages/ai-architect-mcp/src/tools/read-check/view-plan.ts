import type { McpServer } from '@modelcontextprotocol/server'
import {
  containsPoint,
  polygonInteriorPoint,
  resolveElevatorServiceLevels,
  rotateXZ,
  stairFootprintAABB,
} from '@pascal-app/core'
import {
  type AnyNode,
  type DoorNode,
  type ElevatorNode,
  type FenceNode,
  type FloorOpeningNode,
  getScaledDimensions,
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
import { z } from 'zod'
import { type ToolResult, toolSuccess } from '../../helpers/errors'
import {
  DEFAULT_ELEVATOR_SHAFT_WALL_M,
  formatNumber,
  roundToGrid,
  VIEW_PLAN_CELL_SIZE_M,
} from '../../helpers/units'
import { rotationRadToDoorFacing } from '../cross-floor/elevator-bss'
import { getElevatorOuterPolygon, isLightWellNode } from '../cross-floor/placement'
import {
  cardinalOpposite,
  cardinalToArrow,
  formatStairLayoutLabel,
  inferStairShapeFromNode,
  resolveStairEntryExit,
} from '../cross-floor/stair-bss'
import { getFenceGates, reconcileFenceBss } from '../exterior/fence-bss'
import {
  type FenceEntry,
  getAllFences,
  getAllRoofs,
  getRoofCoveredFloor,
} from '../exterior/helpers'
import { formatRoofOverhang, reconcileRoofBss } from '../exterior/roof-bss'
import {
  type FloorTarget,
  getFloorDisplayName,
  getFloorLabel,
  getOrderedFloors,
  isAiArchitectRoofFloor,
  noActiveProjectError,
  resolveFloorTarget,
  unknownFloorError,
} from '../floors/helpers'
import {
  formatItemPlanDimensions,
  isCeilingAttachedAsset,
  isFloorUnderlayItem,
  isWallAttachedAsset,
  itemFootprintPolygon,
  reconcileItemBss,
  yawToFacing,
} from '../items/bss'
import { resolveItemFloorId } from '../items/helpers'
import { type LotBounds, polygonBounds, rectToPolygon } from '../rooms/bss'
import { computeRoomMetrics, readLotBoundsForRooms, sortRoomsSpatial } from '../rooms/helpers'

export type ViewPlanInput = {
  floor?: FloorTarget
}

function centerLabel(text: string, totalWidth: number): string {
  const pad = Math.max(0, Math.floor((totalWidth - text.length) / 2))
  return `${' '.repeat(pad)}${text}`
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function rasterizePolygonOnGrid(
  grid: string[][],
  polygon: readonly [number, number][],
  glyph: string,
  lotBounds: LotBounds,
  cols: number,
  rows: number,
  protectedGlyphs?: ReadonlySet<string>,
  holes: readonly (readonly [number, number][])[] = [],
  conflictGlyphs?: ReadonlySet<string>,
  conflictMarker?: string,
): boolean {
  if (polygon.length < 3) return false
  const b = polygonBounds(polygon)
  const minCol = clamp(Math.floor((b.minX - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
  const maxCol = clamp(Math.floor((b.maxX - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
  const minRow = clamp(Math.floor((b.minZ - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
  const maxRow = clamp(Math.floor((b.maxZ - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
  const ring = polygon.map(([x, z]): [number, number] => [x, z])
  const holeRings = holes.map((h) => h.map(([x, z]): [number, number] => [x, z]))
  const poly = [{ outer: ring, holes: holeRings }]
  let marked = false
  let conflicted = false
  const writeCell = (r: number, c: number) => {
    const existing = grid[r]![c]!
    if (conflictMarker && conflictGlyphs?.has(existing)) {
      grid[r]![c] = conflictMarker
      conflicted = true
    } else if (!protectedGlyphs?.has(existing)) {
      grid[r]![c] = glyph
    }
  }
  for (let r = minRow; r <= maxRow; r++) {
    const cz = lotBounds.minZ + (r + 0.5) * VIEW_PLAN_CELL_SIZE_M
    for (let c = minCol; c <= maxCol; c++) {
      const cx = lotBounds.minX + (c + 0.5) * VIEW_PLAN_CELL_SIZE_M
      if (containsPoint(poly, [cx, cz])) {
        writeCell(r, c)
        marked = true
      }
    }
  }
  if (!marked) {
    const [cx, cz] =
      holeRings.length > 0 || ring.length > 4
        ? polygonInteriorPoint({ polygon: ring, holes: holeRings })
        : [(b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2]
    if (
      cx >= lotBounds.minX &&
      cx <= lotBounds.maxX &&
      cz >= lotBounds.minZ &&
      cz <= lotBounds.maxZ
    ) {
      const c = clamp(Math.floor((cx - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
      const r = clamp(Math.floor((cz - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
      writeCell(r, c)
    }
  }
  return conflicted
}

export async function handleViewPlan(
  operations: SceneOperations,
  input: ViewPlanInput = {},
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

  const lotBounds = readLotBoundsForRooms(operations)
  const displayName = getFloorDisplayName(targetFloor)
  const floorLabel = getFloorLabel(targetFloor)
  const header = `Plan for ${floorLabel} ("${displayName}") — Lot ${formatNumber(lotBounds.width)} x ${formatNumber(lotBounds.depth)} m (1 char = ${formatNumber(VIEW_PLAN_CELL_SIZE_M)} m, N = top)`

  const floorRooms = sortRoomsSpatial(
    (operations.findNodes({ type: 'zone', parentId: targetFloor.id }) as ZoneNode[]).filter(
      (z) => z.spaceRole === 'room' || z.spaceRole === undefined,
    ),
  )
  const floorAllWalls = operations.findNodes({
    type: 'wall',
    parentId: targetFloor.id,
  }) as WallNode[]
  const floorWalls = floorAllWalls.filter((w) => !isRailingWall(w))

  const nodes = operations.getNodes() as Readonly<Record<string, AnyNode>>
  const allStairs = operations.findNodes({ type: 'stair' }) as StairNode[]
  const allElevators = operations.findNodes({ type: 'elevator' }) as ElevatorNode[]
  const allFloorOpenings = operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]

  const floorLightWells = allFloorOpenings
    .filter((o) => o.parentId === targetFloor.id && isLightWellNode(o))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  const floorStairOpenings = allFloorOpenings
    .filter(
      (o) =>
        o.parentId === targetFloor.id &&
        o.source === 'stair' &&
        o.drawnOn !== 'ceiling' &&
        !isLightWellNode(o),
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  const floorStairs = allStairs
    .filter((s) => (s.fromLevelId ?? s.parentId) === targetFloor.id)
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  const floorElevators = allElevators
    .filter((e) =>
      resolveElevatorServiceLevels(e, nodes as Record<string, AnyNode>).some(
        (l) => l.id === targetFloor.id,
      ),
    )
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  const allItems = operations.findNodes({ type: 'item' }) as ItemNode[]
  const floorItems = allItems
    .filter((item) => resolveItemFloorId(item, nodes) === targetFloor.id)
    .sort((a, b) => (a.name ?? a.asset.name).localeCompare(b.name ?? b.asset.name))

  const floorFences: FenceEntry[] = getAllFences(operations)
    .filter((entry) => entry.node.parentId === targetFloor.id)
    .sort((a, b) => (a.node.name ?? '').localeCompare(b.node.name ?? ''))

  const floorRoofs = getAllRoofs(operations)
    .filter((roof) => getRoofCoveredFloor(roof, operations, orderedFloors)?.id === targetFloor.id)
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))

  if (
    floorRooms.length === 0 &&
    floorWalls.length === 0 &&
    floorLightWells.length === 0 &&
    floorStairOpenings.length === 0 &&
    floorStairs.length === 0 &&
    floorElevators.length === 0 &&
    floorItems.length === 0 &&
    floorFences.length === 0 &&
    floorRoofs.length === 0
  ) {
    return toolSuccess(`${header}\nNo rooms on ${floorLabel} yet. Call create_room to add one.`)
  }

  const cols = Math.max(1, Math.round(lotBounds.width / VIEW_PLAN_CELL_SIZE_M))
  const rows = Math.max(1, Math.round(lotBounds.depth / VIEW_PLAN_CELL_SIZE_M))
  const grid: string[][] = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => '.'),
  )

  // 1. Fill room interiors with spaces
  for (const room of floorRooms) {
    if (room.polygon.length < 3) continue
    const b = polygonBounds(room.polygon)
    const minCol = clamp(Math.floor((b.minX - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
    const maxCol = clamp(Math.floor((b.maxX - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
    const minRow = clamp(Math.floor((b.minZ - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
    const maxRow = clamp(Math.floor((b.maxZ - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
    const poly = [{ outer: room.polygon, holes: room.holes ?? [] }]
    for (let r = minRow; r <= maxRow; r++) {
      const cz = lotBounds.minZ + (r + 0.5) * VIEW_PLAN_CELL_SIZE_M
      for (let c = minCol; c <= maxCol; c++) {
        const cx = lotBounds.minX + (c + 0.5) * VIEW_PLAN_CELL_SIZE_M
        if (containsPoint(poly, [cx, cz])) {
          grid[r]![c] = ' '
        }
      }
    }
  }

  // 2. Draw walls on top as '#'
  for (const wall of floorWalls) {
    const dx = wall.end[0] - wall.start[0]
    const dz = wall.end[1] - wall.start[1]
    const length = Math.hypot(dx, dz)
    const steps = Math.max(1, Math.ceil(length / 0.05))
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const x = wall.start[0] + dx * t
      const z = wall.start[1] + dz * t
      if (
        x < lotBounds.minX - 0.1 ||
        x > lotBounds.maxX + 0.1 ||
        z < lotBounds.minZ - 0.1 ||
        z > lotBounds.maxZ + 0.1
      ) {
        continue
      }
      const c = clamp(Math.floor((x - lotBounds.minX + 1e-6) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
      const r = clamp(Math.floor((z - lotBounds.minZ + 1e-6) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
      grid[r]![c] = '#'
    }
  }

  // 2b. Overlay doors ('D') and windows ('W') onto wall '#' cells
  const wallMap = new Map<string, WallNode>(floorWalls.map((w) => [w.id, w]))
  const allDoors = operations.findNodes({ type: 'door' }) as DoorNode[]
  const allWindows = operations.findNodes({ type: 'window' }) as WindowNode[]
  const floorOpenings: Array<DoorNode | WindowNode> = [
    ...allDoors.filter((d) => wallMap.has(d.parentId ?? d.wallId ?? '')),
    ...allWindows.filter((w) => wallMap.has(w.parentId ?? w.wallId ?? '')),
  ].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))

  const openingLegendLines: string[] = []
  for (const opening of floorOpenings) {
    const wall = wallMap.get(opening.parentId ?? opening.wallId ?? '')
    if (!wall) continue
    const dx = wall.end[0] - wall.start[0]
    const dz = wall.end[1] - wall.start[1]
    const wallLength = Math.hypot(dx, dz)
    if (wallLength <= 1e-6) continue
    const ux = dx / wallLength
    const uz = dz / wallLength
    const localX = opening.position[0]
    const halfW = Math.max(0, opening.width / 2)
    const spanStart = localX - halfW
    const spanEnd = localX + halfW
    const glyph = opening.type === 'door' ? 'D' : 'W'

    let marked = false
    const insetStart = spanStart + 0.01
    const insetEnd = spanEnd - 0.01
    if (insetEnd >= insetStart) {
      const spanLen = insetEnd - insetStart
      const steps = Math.max(1, Math.ceil(spanLen / 0.05))
      for (let i = 0; i <= steps; i++) {
        const s = insetStart + (spanLen * i) / steps
        const x = wall.start[0] + ux * s
        const z = wall.start[1] + uz * s
        if (
          x < lotBounds.minX - 0.1 ||
          x > lotBounds.maxX + 0.1 ||
          z < lotBounds.minZ - 0.1 ||
          z > lotBounds.maxZ + 0.1
        ) {
          continue
        }
        const c = clamp(
          Math.floor((x - lotBounds.minX + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
          0,
          cols - 1,
        )
        const r = clamp(
          Math.floor((z - lotBounds.minZ + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
          0,
          rows - 1,
        )
        grid[r]![c] = glyph
        marked = true
      }
    }
    if (!marked) {
      const cx = wall.start[0] + ux * localX
      const cz = wall.start[1] + uz * localX
      if (
        cx >= lotBounds.minX - 0.1 &&
        cx <= lotBounds.maxX + 0.1 &&
        cz >= lotBounds.minZ - 0.1 &&
        cz <= lotBounds.maxZ + 0.1
      ) {
        const c = clamp(
          Math.floor((cx - lotBounds.minX + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
          0,
          cols - 1,
        )
        const r = clamp(
          Math.floor((cz - lotBounds.minZ + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
          0,
          rows - 1,
        )
        grid[r]![c] = glyph
      }
    }

    if (opening.type === 'door') {
      const typeStr =
        opening.openingKind === 'opening'
          ? opening.doorType === 'hinged'
            ? 'opening'
            : `${opening.doorType}, opening`
          : opening.doorType
      openingLegendLines.push(
        `- D: ${opening.name} (${typeStr}, ${formatNumber(roundToGrid(opening.width))} x ${formatNumber(roundToGrid(opening.height))} m)`,
      )
    } else {
      const sill = roundToGrid(Math.max(0, opening.position[1] - opening.height / 2))
      openingLegendLines.push(
        `- W: ${opening.name} (${opening.windowType}, ${formatNumber(roundToGrid(opening.width))} x ${formatNumber(roundToGrid(opening.height))} m, sill ${formatNumber(sill)} m)`,
      )
    }
  }

  // 2c. Overlay cross-floor parts in priority order (later overwrites earlier):
  //     1. 'L' (light wells)
  //     2. 'O' (stair floor openings from the floor below)
  //     3. 'S' (stairs starting on this floor, with climb/exit arrows ^ v > <)
  //     4. 'E' (elevators serving this floor, with door arrow ^ v > <)
  const floorById = new Map<string, LevelNode>(orderedFloors.map((f) => [f.id, f]))
  const stairById = new Map<string, StairNode>(allStairs.map((s) => [s.id, s]))

  const placeArrowOnCell = (
    wx: number,
    wz: number,
    arrow: string,
    expectedGlyph: string,
  ): { r: number; c: number } | null => {
    if (wx < lotBounds.minX || wx > lotBounds.maxX || wz < lotBounds.minZ || wz > lotBounds.maxZ) {
      return null
    }
    const c = clamp(Math.floor((wx - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
    const r = clamp(Math.floor((wz - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
    if (grid[r]![c] === expectedGlyph) {
      grid[r]![c] = arrow
      return { r, c }
    }
    return null
  }

  const lightWellLegendLines: string[] = []
  for (const lw of floorLightWells) {
    rasterizePolygonOnGrid(grid, lw.polygon, 'L', lotBounds, cols, rows)
    const b = polygonBounds(lw.polygon)
    const w = roundToGrid(b.maxX - b.minX)
    const d = roundToGrid(b.maxZ - b.minZ)
    lightWellLegendLines.push(
      `- L: ${lw.name ?? 'Light Well'} (${floorLabel}, ${formatNumber(w)} x ${formatNumber(d)} m)`,
    )
  }

  const stairOpeningLegendLines: string[] = []
  const sortedStairOpenings = [...floorStairOpenings].sort((a, b) => {
    const na = a.ownerId ? (stairById.get(a.ownerId)?.name ?? '') : ''
    const nb = b.ownerId ? (stairById.get(b.ownerId)?.name ?? '') : ''
    return na.localeCompare(nb)
  })
  for (const opening of sortedStairOpenings) {
    rasterizePolygonOnGrid(grid, opening.polygon, 'O', lotBounds, cols, rows)
    const owner = opening.ownerId ? stairById.get(opening.ownerId) : undefined
    const ownerName = owner?.name ?? 'Stair'
    const sourceFloor = owner ? floorById.get(owner.fromLevelId ?? owner.parentId ?? '') : undefined
    const fromLabel = sourceFloor ? getFloorLabel(sourceFloor) : 'floor 0'
    const b = polygonBounds(opening.polygon)
    const w = Number((b.maxX - b.minX).toFixed(2))
    const d = Number((b.maxZ - b.minZ).toFixed(2))
    stairOpeningLegendLines.push(
      `- O: Opening for ${ownerName} (from ${fromLabel}, ${formatNumber(w)} x ${formatNumber(d)} m)`,
    )
  }

  const stairLegendLines: string[] = []
  for (const stair of floorStairs) {
    const segPolys = stairSegmentFootprints(stair, nodes)
    const aabb = stairFootprintAABB(stair, nodes)
    const polysToDraw =
      segPolys.length > 0
        ? segPolys
        : aabb
          ? [rectToPolygon({ minX: aabb.minX, maxX: aabb.maxX, minZ: aabb.minZ, maxZ: aabb.maxZ })]
          : []
    for (const poly of polysToDraw) {
      rasterizePolygonOnGrid(grid, poly, 'S', lotBounds, cols, rows)
    }

    const inferred = inferStairShapeFromNode(stair, nodes)
    const access = resolveStairEntryExit(stair, nodes)
    if (access) {
      const climbArrow = cardinalToArrow(cardinalOpposite(access.entry.facing))
      let footCell: { r: number; c: number } | null = null
      for (const dist of [0.2, 0.35, 0.1]) {
        const fx = access.entry.point[0] - access.entry.outwardVector[0] * dist
        const fz = access.entry.point[1] - access.entry.outwardVector[1] * dist
        footCell = placeArrowOnCell(fx, fz, climbArrow, 'S')
        if (footCell) break
      }
      if (inferred.layout !== 'straight') {
        const exitArrow = cardinalToArrow(access.exit.facing)
        for (const dist of [0.2, 0.35, 0.1]) {
          const hx = access.exit.point[0] - access.exit.outwardVector[0] * dist
          const hz = access.exit.point[1] - access.exit.outwardVector[1] * dist
          const c = clamp(Math.floor((hx - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M), 0, cols - 1)
          const r = clamp(Math.floor((hz - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
          if (footCell && footCell.r === r && footCell.c === c) continue
          if (placeArrowOnCell(hx, hz, exitArrow, 'S')) break
        }
      }
    }

    const destFloor = stair.toLevelId ? (floorById.get(stair.toLevelId) ?? null) : null
    const destSuffix = destFloor
      ? isAiArchitectRoofFloor(destFloor)
        ? 'roof'
        : String(destFloor.level)
      : 'none'
    const spanLabel = isAiArchitectRoofFloor(targetFloor)
      ? `roof -> ${destSuffix}`
      : `floor ${targetFloor.level} -> ${destSuffix}`
    const dirLabel = inferred.turn ? `${inferred.climb} -> ${inferred.turn}` : inferred.climb
    const wellPart =
      inferred.wellWidth && inferred.wellWidth > 0
        ? `, well ${formatNumber(inferred.wellWidth)} m`
        : ''
    const accessPart = access
      ? `, entry from ${access.entry.facing}, exits ${access.exit.facing}`
      : ''
    const w = aabb ? Number((aabb.maxX - aabb.minX).toFixed(2)) : inferred.width
    const d = aabb ? Number((aabb.maxZ - aabb.minZ).toFixed(2)) : 0
    stairLegendLines.push(
      `- S: ${stair.name ?? 'Stair'} (${spanLabel}, ${formatStairLayoutLabel(inferred.layout)}${wellPart}, climbs ${dirLabel}${accessPart}, ${formatNumber(w)} x ${formatNumber(d)} m)`,
    )
  }

  const elevatorLegendLines: string[] = []
  for (const elevator of floorElevators) {
    const poly = getElevatorOuterPolygon(elevator)
    rasterizePolygonOnGrid(grid, poly, 'E', lotBounds, cols, rows)

    const doorFacing = rotationRadToDoorFacing(elevator.rotation ?? 0)
    const doorArrow = cardinalToArrow(doorFacing)
    const [dx, dz] = rotateXZ(0, -1, elevator.rotation ?? 0)
    const wallThickness = Math.max(
      elevator.shaftWallThickness ?? DEFAULT_ELEVATOR_SHAFT_WALL_M,
      0.04,
    )
    const clearD = Math.max(elevator.shaftDepth ?? elevator.depth, elevator.depth, 0.8)
    const outerHalfD = clearD / 2 + wallThickness
    for (const inset of [0.12, 0.2, 0.05]) {
      const mx = elevator.position[0] + dx * Math.max(0, outerHalfD - inset)
      const mz = elevator.position[2] + dz * Math.max(0, outerHalfD - inset)
      if (placeArrowOnCell(mx, mz, doorArrow, 'E')) break
    }

    const serviceLevels = resolveElevatorServiceLevels(elevator, nodes as Record<string, AnyNode>)
    const fromL = serviceLevels[0]
    const toL = serviceLevels.at(-1)
    const fromShort = fromL ? (isAiArchitectRoofFloor(fromL) ? 'roof' : String(fromL.level)) : '0'
    const toShort = toL ? (isAiArchitectRoofFloor(toL) ? 'roof' : String(toL.level)) : '1'
    const b = polygonBounds(poly)
    const w = roundToGrid(b.maxX - b.minX)
    const d = roundToGrid(b.maxZ - b.minZ)
    const skipped = (elevator.disabledLevelIds ?? []).includes(targetFloor.id)
    const skipPart = skipped ? ', skipped' : ''
    elevatorLegendLines.push(
      `- E: ${elevator.name ?? 'Elevator'} (floors ${fromShort} -> ${toShort}, ${formatNumber(w)} x ${formatNumber(d)} m, door facing ${doorFacing}, ${elevator.shaftStyle ?? 'solid'}${skipPart})`,
    )
  }

  // 2d. Overlay fences/railings ('=') and gates ('G') without overwriting '#', 'D', 'W'
  const wallOpeningGlyphs = new Set(['#', 'D', 'W'])
  const fenceLegendLines: string[] = []
  for (const entry of floorFences) {
    const start = entry.node.start
    const end = entry.node.end
    const dx = end[0] - start[0]
    const dz = end[1] - start[1]
    const length = Math.hypot(dx, dz)
    if (length > 1e-6) {
      const steps = Math.max(1, Math.ceil(length / 0.05))
      for (let i = 0; i <= steps; i++) {
        const t = i / steps
        const x = start[0] + dx * t
        const z = start[1] + dz * t
        if (
          x < lotBounds.minX - 0.1 ||
          x > lotBounds.maxX + 0.1 ||
          z < lotBounds.minZ - 0.1 ||
          z > lotBounds.maxZ + 0.1
        ) {
          continue
        }
        const c = clamp(
          Math.floor((x - lotBounds.minX + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
          0,
          cols - 1,
        )
        const r = clamp(
          Math.floor((z - lotBounds.minZ + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
          0,
          rows - 1,
        )
        if (!wallOpeningGlyphs.has(grid[r]![c]!)) {
          grid[r]![c] = '='
        }
      }

      if (entry.kind === 'fence') {
        const gates = getFenceGates(entry.node as FenceNode, nodes)
        const ux = dx / length
        const uz = dz / length
        for (const gate of gates) {
          const spanStart = Math.max(0, gate.center - gate.width / 2)
          const spanEnd = Math.min(length, gate.center + gate.width / 2)
          const spanLen = Math.max(0, spanEnd - spanStart)
          const gSteps = Math.max(1, Math.ceil(spanLen / 0.05))
          for (let i = 0; i <= gSteps; i++) {
            const s = spanStart + (spanLen * i) / gSteps
            const x = start[0] + ux * s
            const z = start[1] + uz * s
            if (
              x < lotBounds.minX - 0.1 ||
              x > lotBounds.maxX + 0.1 ||
              z < lotBounds.minZ - 0.1 ||
              z > lotBounds.maxZ + 0.1
            ) {
              continue
            }
            const c = clamp(
              Math.floor((x - lotBounds.minX + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
              0,
              cols - 1,
            )
            const r = clamp(
              Math.floor((z - lotBounds.minZ + 1e-6) / VIEW_PLAN_CELL_SIZE_M),
              0,
              rows - 1,
            )
            if (!wallOpeningGlyphs.has(grid[r]![c]!)) {
              grid[r]![c] = 'G'
            }
          }
        }
      }
    }

    const reconciled = reconcileFenceBss({
      entry,
      operations,
      targetFloor,
      orderedFloors,
      lotBounds,
    })
    const gateSuffix = reconciled.gateSummary ? `, ${reconciled.gateSummary}` : ''
    fenceLegendLines.push(
      `- =: ${entry.node.name ?? 'Fence'} (${reconciled.style}, ${formatNumber(reconciled.length)} m, height ${formatNumber(reconciled.height)} m${gateSuffix})`,
    )
  }

  const roofLegendLines: string[] = []
  for (const roof of floorRoofs) {
    const reconciled = reconcileRoofBss({
      roof,
      operations,
      coveredFloor: targetFloor,
      orderedFloors,
      lotBounds,
    })
    const pitchPart = reconciled.type === 'flat' ? '' : `, pitch ${reconciled.pitch} deg`
    roofLegendLines.push(
      `- ${roof.name ?? 'Roof'}: ${reconciled.type} (${reconciled.system})${pitchPart}, overhang ${formatRoofOverhang(reconciled.overhang)}, ${reconciled.scopeSummary}`,
    )
  }

  // 2e. Overlay floor-standing non-underlay items ('a'..'z', then '*') without overwriting '#', 'D', 'W', '=', 'G',
  //     and mark overlaps with stairs/openings/light wells ('S', 'O', 'L') as 'X'.
  const protectedGlyphs = new Set(['#', 'D', 'W', '=', 'G'])
  const crossFloorConflictGlyphs = new Set(['S', 'O', 'L', 'E', '^', 'v', '>', '<', 'X'])
  let hasCrossFloorItemConflict = false
  const floorStandingNonUnderlay = floorItems.filter(
    (item) =>
      item.parentId === targetFloor.id && !item.asset.attachTo && !isFloorUnderlayItem(item),
  )
  const floorUnderlays = floorItems.filter(
    (item) => item.parentId === targetFloor.id && !item.asset.attachTo && isFloorUnderlayItem(item),
  )
  const wallItems = floorItems.filter((item) => isWallAttachedAsset(item.asset))
  const ceilingItems = floorItems.filter((item) => isCeilingAttachedAsset(item.asset))
  const surfaceItems = floorItems.filter(
    (item) =>
      item.parentId !== targetFloor.id &&
      item.parentId !== null &&
      nodes[item.parentId]?.type === 'item',
  )

  const itemLegendLines: string[] = []
  floorStandingNonUnderlay.forEach((item, idx) => {
    const glyph = idx < 26 ? String.fromCharCode(97 + idx) : '*'
    const poly = itemFootprintPolygon(item)
    const conflicted = rasterizePolygonOnGrid(
      grid,
      poly,
      glyph,
      lotBounds,
      cols,
      rows,
      protectedGlyphs,
      [],
      crossFloorConflictGlyphs,
      'X',
    )
    if (conflicted) hasCrossFloorItemConflict = true
    const dims = getScaledDimensions(item)
    const facing = yawToFacing(item.rotation[1] ?? 0)
    const itemName = item.name ?? item.asset.name
    itemLegendLines.push(
      `- ${glyph}: ${itemName} (${item.asset.id}, ${formatItemPlanDimensions(dims)}, facing ${facing})`,
    )
  })
  for (const item of floorUnderlays) {
    const dims = getScaledDimensions(item)
    const facing = yawToFacing(item.rotation[1] ?? 0)
    const itemName = item.name ?? item.asset.name
    itemLegendLines.push(
      `- rug: ${itemName} (${item.asset.id}, ${formatItemPlanDimensions(dims)}, facing ${facing})`,
    )
  }
  for (const item of wallItems) {
    const bss = reconcileItemBss({ item, nodes, orderedFloors, lotBounds })
    const elev = bss.elevation ?? Math.max(0, roundToGrid(item.position[1]))
    const itemName = item.name ?? item.asset.name
    const locationStr = bss.against ?? 'wall'
    itemLegendLines.push(
      `- wall: ${itemName} (${item.asset.id}, ${locationStr}, elevation ${formatNumber(elev)} m)`,
    )
  }
  for (const item of ceilingItems) {
    const dims = getScaledDimensions(item)
    const itemName = item.name ?? item.asset.name
    itemLegendLines.push(
      `- ceiling: ${itemName} (${item.asset.id}, ${formatItemPlanDimensions(dims)})`,
    )
  }
  for (const item of surfaceItems) {
    const host = item.parentId ? nodes[item.parentId] : undefined
    const hostName = host?.name ?? 'surface'
    const dims = getScaledDimensions(item)
    const itemName = item.name ?? item.asset.name
    itemLegendLines.push(
      `- on ${hostName}: ${itemName} (${item.asset.id}, ${formatItemPlanDimensions(dims)})`,
    )
  }

  // 3. Place room codes R1, R2, ... centered inside each room
  const legendLines: string[] = []
  floorRooms.forEach((room, index) => {
    const code = `R${index + 1}`
    const { bounds, width, depth, area } = computeRoomMetrics(room)
    const tags: string[] = []
    if (room.floor?.support === 'open') tags.push('mezzanine')
    else if (room.hasCeiling === false) tags.push('outdoor')
    const tagSuffix = tags.length > 0 ? `, ${tags.join(', ')}` : ''
    legendLines.push(
      `- ${code}: ${room.name} (${formatNumber(width)} x ${formatNumber(depth)} m, ${formatNumber(area)} m²${tagSuffix})`,
    )

    const [cx, cz] =
      room.polygon.length >= 3 && (room.polygon.length > 4 || (room.holes?.length ?? 0) > 0)
        ? polygonInteriorPoint({
            polygon: room.polygon as [number, number][],
            holes: (room.holes ?? []) as [number, number][][],
          })
        : [(bounds.minX + bounds.maxX) / 2, (bounds.minZ + bounds.maxZ) / 2]
    if (cx < lotBounds.minX || cx > lotBounds.maxX || cz < lotBounds.minZ || cz > lotBounds.maxZ) {
      return
    }
    const targetRow = clamp(Math.floor((cz - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
    const idealStartCol = clamp(
      Math.floor((cx - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M) - Math.floor(code.length / 2),
      0,
      Math.max(0, cols - code.length),
    )

    // Prefer an interior row without wall '#' or opening/cross-floor overlap, and avoid item glyphs if possible
    const canPlaceAt = (r: number, startC: number, avoidItems = false): boolean => {
      if (r < 0 || r >= rows || startC < 0 || startC + code.length > cols) return false
      for (let k = 0; k < code.length; k++) {
        const cell = grid[r]![startC + k]
        if (
          cell === '#' ||
          cell === 'D' ||
          cell === 'W' ||
          cell === 'S' ||
          cell === 'O' ||
          cell === 'L' ||
          cell === 'E' ||
          cell === '^' ||
          cell === 'v' ||
          cell === '>' ||
          cell === '<' ||
          cell === '=' ||
          cell === 'G'
        ) {
          return false
        }
        if (avoidItems && cell !== ' ' && cell !== '.') {
          return false
        }
      }
      return true
    }

    let chosenRow = targetRow
    let chosenCol = idealStartCol
    if (!canPlaceAt(chosenRow, chosenCol, true)) {
      const offsets = [-1, 1, -2, 2]
      let placedCleanly = false
      outerClean: for (const dr of [0, ...offsets]) {
        for (const dc of [0, ...offsets]) {
          if (canPlaceAt(targetRow + dr, idealStartCol + dc, true)) {
            chosenRow = targetRow + dr
            chosenCol = idealStartCol + dc
            placedCleanly = true
            break outerClean
          }
        }
      }
      if (!placedCleanly && !canPlaceAt(chosenRow, chosenCol, false)) {
        outer: for (const dr of [0, ...offsets]) {
          for (const dc of [0, ...offsets]) {
            if (canPlaceAt(targetRow + dr, idealStartCol + dc, false)) {
              chosenRow = targetRow + dr
              chosenCol = idealStartCol + dc
              break outer
            }
          }
        }
      }
    }

    for (let k = 0; k < code.length && chosenCol + k < cols; k++) {
      grid[chosenRow]![chosenCol + k] = code[k]!
    }
  })

  const border = `+${'-'.repeat(cols)}+`
  const frameWidth = cols + 2
  const planLines = [
    header,
    '',
    centerLabel('N (lot north edge)', frameWidth),
    border,
    ...grid.map((row) => `|${row.join('')}|`),
    border,
    centerLabel('S (lot south edge / front gate)', frameWidth),
  ]

  if (legendLines.length > 0) {
    planLines.push('', 'Legend:', ...legendLines)
  }

  if (openingLegendLines.length > 0) {
    planLines.push('', 'Openings:', ...openingLegendLines)
  }

  if (stairLegendLines.length > 0) {
    planLines.push('', 'Stairs:', ...stairLegendLines)
  }

  if (stairOpeningLegendLines.length > 0) {
    planLines.push('', 'Stair openings:', ...stairOpeningLegendLines)
  }

  if (lightWellLegendLines.length > 0) {
    planLines.push('', 'Light wells:', ...lightWellLegendLines)
  }

  if (elevatorLegendLines.length > 0) {
    planLines.push('', 'Elevators:', ...elevatorLegendLines)
  }

  if (itemLegendLines.length > 0) {
    planLines.push('', 'Items:', ...itemLegendLines)
  }

  if (fenceLegendLines.length > 0) {
    planLines.push('', 'Fences & Railings:', ...fenceLegendLines)
  }

  if (roofLegendLines.length > 0) {
    planLines.push('', 'Roofs:', ...roofLegendLines)
  }

  if (hasCrossFloorItemConflict) {
    planLines.push(
      '',
      'Conflicts:',
      '- X: Floor item overlaps stair / stair opening / light well / elevator',
    )
  }

  return toolSuccess(planLines.join('\n'))
}

export function registerViewPlanTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'view_plan',
    {
      title: 'View floor plan',
      description:
        'Render an ASCII 2D floor plan of a floor (1 char = 0.25 m, north at top, south/street at bottom) with lot border, walls (#), doors (D), windows (W), fences/railings (=), gates (G), stairs (S with arrows ^ v > <), stair openings (O), light wells (L), elevators (E with door arrows), floor items (a..z), empty space (.), room codes, and legend.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Target floor index (0, 1, ...) or "roof". Defaults to 0.'),
      }),
    },
    async (args) => handleViewPlan(operations, args),
  )
}
