export const GRID_STEP_M = 0.05
export const LOT_MIN_M = 2.0
export const LOT_MAX_M = 200.0
export const ROOM_MIN_SIZE_M = 0.6
export const ROOM_MAX_NAME_LENGTH = 120
export const VIEW_PLAN_CELL_SIZE_M = 0.25
export const FLOOR_MIN_HEIGHT_M = 2.0
export const FLOOR_MAX_HEIGHT_M = 8.0
export const DEFAULT_FLOOR_0_HEIGHT_M = 3.6
export const DEFAULT_UPPER_FLOOR_HEIGHT_M = 3.3
export const DEFAULT_ROOF_FLOOR_HEIGHT_M = 2.8
export const DEFAULT_EXTERIOR_WALL_THICKNESS_M = 0.2
export const DEFAULT_INTERIOR_WALL_THICKNESS_M = 0.1
export const DEFAULT_SLAB_THICKNESS_M = 0.15
export const LOT_SOUTH_FRONT_EDGE = 2
export const LOT_NORTH_ROTATION = 0
export const OPENING_MIN_SIZE_M = 0.3
export const DEFAULT_DOOR_WIDTH_M = 0.9
export const DEFAULT_DOOR_HEIGHT_M = 2.2
export const DEFAULT_WINDOW_WIDTH_M = 1.2
export const DEFAULT_WINDOW_HEIGHT_M = 1.4
export const DEFAULT_WINDOW_SILL_M = 0.9
export const DEFAULT_EDGE_ALIGN_OFFSET_M = 0.2
export const DEFAULT_STAIR_WIDTH_M = 0.9
export const STAIR_MIN_WIDTH_M = 0.6
export const LIGHT_WELL_MIN_SIZE_M = 0.6
export const DEFAULT_ELEVATOR_SIZE_M = 1.5
export const ELEVATOR_MIN_SIZE_M = 1.0
export const DEFAULT_ELEVATOR_SHAFT_WALL_M = 0.09

/**
 * Round a length in meters to the nearest 0.05 m multiple,
 * avoiding floating-point noise (e.g. 5.050000000000001 -> 5.05).
 */
export function roundToGrid(value: number): number {
  const rounded = Math.round(value / GRID_STEP_M) * GRID_STEP_M
  return Number(rounded.toFixed(2))
}

/**
 * Format a numeric dimension/area for concise English tool output.
 * Always shows at least 1 decimal place (5.0, 20.0, 3.6), or 2 when needed (5.05).
 */
export function formatNumber(value: number): string {
  const fixed2 = value.toFixed(2)
  return fixed2.endsWith('0') ? value.toFixed(1) : fixed2
}

/**
 * Validate raw lot dimensions before rounding.
 */
export function isValidLotDimension(value: number): boolean {
  return (
    typeof value === 'number' && Number.isFinite(value) && value >= LOT_MIN_M && value <= LOT_MAX_M
  )
}

/**
 * Validate raw floor height before rounding.
 */
export function isValidFloorHeight(value: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= FLOOR_MIN_HEIGHT_M &&
    value <= FLOOR_MAX_HEIGHT_M
  )
}

export function formatWarningsLine(warningCount: number): string {
  if (warningCount === 0) return '0 new warnings.'
  if (warningCount === 1) return '1 new warning. Call check_design to read it.'
  return `${warningCount} new warnings. Call check_design to read them.`
}
