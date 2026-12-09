import { getLevelDisplayName, getLevelElevations } from '@pascal-app/core'
import type { SceneGraph } from '@pascal-app/core/clone-scene-graph'
import type { AnyNodeId, LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { saveDraft } from '../../helpers/scene'
import {
  DEFAULT_UPPER_FLOOR_HEIGHT_M,
  FLOOR_MAX_HEIGHT_M,
  FLOOR_MIN_HEIGHT_M,
  formatNumber,
  isValidFloorHeight,
  roundToGrid,
} from '../../helpers/units'

export const AI_ARCHITECT_ROOF_ROLE = 'roof'
export const FLOOR_MAX_NAME_LENGTH = 120

export type FloorTarget = number | 'roof'

/**
 * Whether a Pascal LevelNode represents the AI Architect roof/terrace floor.
 */
export function isAiArchitectRoofFloor(floor: LevelNode): boolean {
  return floor.metadata?.aiArchitectRole === AI_ARCHITECT_ROOF_ROLE
}

/**
 * Whether a Pascal LevelNode is Pascal's internal technical roof container (`metadata.role === 'roof'`)
 * created to hold `RoofNode` geometry above the building, distinct from the user-facing `"roof"` terrace floor.
 */
export function isPascalRoofContainerLevel(floor: LevelNode): boolean {
  return floor.metadata?.role === AI_ARCHITECT_ROOF_ROLE && !isAiArchitectRoofFloor(floor)
}

/**
 * Return all Pascal technical roof container levels ordered bottom-to-top.
 */
export function getPascalRoofContainerLevels(operations: SceneOperations): LevelNode[] {
  return (operations.findNodes({ type: 'level' }) as LevelNode[])
    .filter(isPascalRoofContainerLevel)
    .sort((a, b) => a.level - b.level)
}

/**
 * Return all user-visible floors ordered bottom-to-top, with the AI Architect roof floor always last
 * and Pascal's internal technical roof container levels excluded.
 */
export function getOrderedFloors(operations: SceneOperations): LevelNode[] {
  const levels = (operations.findNodes({ type: 'level' }) as LevelNode[]).filter(
    (floor) => !isPascalRoofContainerLevel(floor),
  )
  return levels.sort((a, b) => {
    const aRoof = isAiArchitectRoofFloor(a)
    const bRoof = isAiArchitectRoofFloor(b)
    if (aRoof !== bRoof) return aRoof ? 1 : -1
    return a.level - b.level
  })
}

export function findRoofFloor(floors: readonly LevelNode[]): LevelNode | undefined {
  return floors.find(isAiArchitectRoofFloor)
}

export function getStandardFloors(floors: readonly LevelNode[]): LevelNode[] {
  return floors.filter((floor) => !isAiArchitectRoofFloor(floor))
}

export function getTopStandardFloor(floors: readonly LevelNode[]): LevelNode | undefined {
  const standard = getStandardFloors(floors)
  return standard.at(-1)
}

/**
 * Human-readable floor name, keeping custom names and defaulting to
 * "Ground floor", "Floor N", or "Roof".
 */
export function getFloorDisplayName(floor: LevelNode): string {
  if (isAiArchitectRoofFloor(floor)) {
    const trimmed = floor.name?.trim()
    return trimmed && trimmed.length > 0 ? trimmed : 'Roof'
  }
  return getLevelDisplayName(floor)
}

export function getFloorLabel(floor: LevelNode): string {
  return isAiArchitectRoofFloor(floor) ? 'roof floor' : `floor ${floor.level}`
}

export function getFloorShortTag(floor: LevelNode): string {
  return isAiArchitectRoofFloor(floor) ? 'roof' : `floor ${floor.level}`
}

/**
 * Resolve a floor target (`0`, `1`, ..., or `"roof"`) against ordered floors.
 */
export function resolveFloorTarget(
  floors: readonly LevelNode[],
  target: FloorTarget,
): LevelNode | null {
  if (target === 'roof') {
    return findRoofFloor(floors) ?? null
  }
  if (typeof target !== 'number' || !Number.isInteger(target)) {
    return null
  }
  return floors.find((floor) => !isAiArchitectRoofFloor(floor) && floor.level === target) ?? null
}

export function formatAvailableFloorTargets(floors: readonly LevelNode[]): string {
  return floors
    .map((floor) => (isAiArchitectRoofFloor(floor) ? '"roof"' : String(floor.level)))
    .join(', ')
}

export function unknownFloorError(
  floors: readonly LevelNode[],
  target: FloorTarget,
): ToolErrorResult {
  const available = formatAvailableFloorTargets(floors)
  if (target === 'roof') {
    const fix = available
      ? `Use one of: ${available}, or call add_floor with kind: "roof" first.`
      : 'No floors exist yet.'
    return toolError('unknown_floor', 'No roof floor exists in the active project.', fix)
  }
  const fix = available ? `Use one of: ${available}.` : 'No floors exist yet.'
  return toolError('unknown_floor', `No floor matches ${target}.`, fix)
}

export function noActiveProjectError(): ToolErrorResult {
  return toolError(
    'no_active_project',
    'No project is currently open.',
    'Call create_project or open_project first.',
  )
}

export function validateAndRoundFloorHeight(
  rawHeight: number,
): { ok: true; height: number } | { ok: false; error: ToolErrorResult } {
  if (!isValidFloorHeight(rawHeight)) {
    return {
      ok: false,
      error: toolError(
        'invalid_height',
        `Floor height (${rawHeight} m) is out of range.`,
        `Pass height between ${formatNumber(FLOOR_MIN_HEIGHT_M)} and ${formatNumber(FLOOR_MAX_HEIGHT_M)} m.`,
      ),
    }
  }
  return { ok: true, height: roundToGrid(rawHeight) }
}

export function validateFloorName(
  rawName: string,
): { ok: true; name: string } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawName.trim()
  if (trimmed.length < 1 || trimmed.length > FLOOR_MAX_NAME_LENGTH) {
    return {
      ok: false,
      error: toolError(
        'invalid_name',
        `Floor name must be between 1 and ${FLOOR_MAX_NAME_LENGTH} characters.`,
        `Provide a non-empty floor name with at most ${FLOOR_MAX_NAME_LENGTH} characters.`,
      ),
    }
  }
  return { ok: true, name: trimmed }
}

export function readFloorElevations(
  operations: SceneOperations,
): ReturnType<typeof getLevelElevations> {
  return getLevelElevations(operations.getNodes())
}

export function getFloorMetrics(
  floor: LevelNode,
  elevations: ReturnType<typeof getLevelElevations>,
): { height: number; baseElevation: number } {
  const entry = elevations.get(floor.id)
  return {
    height: entry?.height ?? floor.height ?? DEFAULT_UPPER_FLOOR_HEIGHT_M,
    baseElevation: entry?.baseY ?? 0,
  }
}

export function formatFloorsNowLine(
  floors: readonly LevelNode[],
  elevations: ReturnType<typeof getLevelElevations>,
): string {
  if (floors.length === 0) {
    return 'Floors now: none.'
  }
  const summary = floors
    .map((floor) => {
      const label = isAiArchitectRoofFloor(floor) ? 'roof' : String(floor.level)
      const { height } = getFloorMetrics(floor, elevations)
      return `${label} (${formatNumber(height)} m)`
    })
    .join(', ')
  return `Floors now: ${summary}.`
}

export function countRoomsByFloor(operations: SceneOperations): Map<string, number> {
  const counts = new Map<string, number>()
  const zones = operations.findNodes({ type: 'zone' })
  for (const zone of zones) {
    const floorId = operations.resolveLevelId(zone.id as AnyNodeId)
    if (!floorId) continue
    counts.set(floorId, (counts.get(floorId) ?? 0) + 1)
  }
  return counts
}

/**
 * Save draft and restore the previous scene graph if persistence fails.
 */
export async function saveDraftOrRollback(
  operations: SceneOperations,
  operation: string,
  previousGraph: SceneGraph,
): Promise<ToolErrorResult | null> {
  try {
    await saveDraft(operations, operation)
    return null
  } catch {
    operations.loadJSON(previousGraph)
    return toolError(
      'storage_unavailable',
      'Could not save the updated floors to storage. Previous floor state was restored.',
      'Check the server storage connection and try again.',
    )
  }
}
