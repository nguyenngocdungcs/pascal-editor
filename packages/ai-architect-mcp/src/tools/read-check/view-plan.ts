import type { McpServer } from '@modelcontextprotocol/server'
import { containsPoint } from '@pascal-app/core'
import type { WallNode, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolSuccess } from '../../helpers/errors'
import { formatNumber, VIEW_PLAN_CELL_SIZE_M } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorDisplayName,
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  resolveFloorTarget,
  unknownFloorError,
} from '../floors/helpers'
import { polygonBounds } from '../rooms/bss'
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
  const floorWalls = operations.findNodes({ type: 'wall', parentId: targetFloor.id }) as WallNode[]

  if (floorRooms.length === 0 && floorWalls.length === 0) {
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

    const cx = (bounds.minX + bounds.maxX) / 2
    const cz = (bounds.minZ + bounds.maxZ) / 2
    if (cx < lotBounds.minX || cx > lotBounds.maxX || cz < lotBounds.minZ || cz > lotBounds.maxZ) {
      return
    }
    const targetRow = clamp(Math.floor((cz - lotBounds.minZ) / VIEW_PLAN_CELL_SIZE_M), 0, rows - 1)
    const idealStartCol = clamp(
      Math.floor((cx - lotBounds.minX) / VIEW_PLAN_CELL_SIZE_M) - Math.floor(code.length / 2),
      0,
      Math.max(0, cols - code.length),
    )

    // Prefer an interior row without wall '#' overlap if possible
    const canPlaceAt = (r: number, startC: number): boolean => {
      if (r < 0 || r >= rows || startC < 0 || startC + code.length > cols) return false
      for (let k = 0; k < code.length; k++) {
        if (grid[r]![startC + k] === '#') return false
      }
      return true
    }

    let chosenRow = targetRow
    let chosenCol = idealStartCol
    if (!canPlaceAt(chosenRow, chosenCol)) {
      const offsets = [-1, 1, -2, 2]
      outer: for (const dr of [0, ...offsets]) {
        for (const dc of [0, ...offsets]) {
          if (canPlaceAt(targetRow + dr, idealStartCol + dc)) {
            chosenRow = targetRow + dr
            chosenCol = idealStartCol + dc
            break outer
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

  return toolSuccess(planLines.join('\n'))
}

export function registerViewPlanTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'view_plan',
    {
      title: 'View floor plan',
      description:
        'Render an ASCII 2D floor plan of a floor (1 char = 0.25 m, north at top, south/street at bottom) with lot border, walls (#), empty space (.), room codes, and legend.',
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
