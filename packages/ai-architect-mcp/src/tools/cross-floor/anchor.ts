import { resolveElevatorServiceLevels, rotateXZ, stairFootprintAABB } from '@pascal-app/core'
import type {
  AnyNode,
  ElevatorNode,
  FloorOpeningNode,
  LevelNode,
  StairNode,
  ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import {
  DEFAULT_ELEVATOR_SHAFT_WALL_M,
  formatNumber,
  ROOM_MAX_NAME_LENGTH,
  roundToGrid,
} from '../../helpers/units'
import { getFloorLabel } from '../floors/helpers'
import { isPlainObject, type LotBounds, polygonBounds, type Rect2D } from '../rooms/bss'
import { getAllProjectRooms } from '../rooms/helpers'

export const CROSS_FLOOR_ANCHOR_KEYS = [
  'in',
  'north_of',
  'south_of',
  'east_of',
  'west_of',
  'from',
  'above',
] as const

export type CrossFloorAnchorKey = (typeof CROSS_FLOOR_ANCHOR_KEYS)[number]

export const CROSS_FLOOR_REF_KEYS = [
  'in',
  'north_of',
  'south_of',
  'east_of',
  'west_of',
  'above',
] as const

export const ALL_CROSS_FLOOR_REF_KEYS = [...CROSS_FLOOR_REF_KEYS, 'host_room'] as const

export const CARDINAL_DIRECTIONS = ['north', 'south', 'east', 'west'] as const
export type CardinalDirection = (typeof CARDINAL_DIRECTIONS)[number]

export const CROSS_FLOOR_FROM_EDGES = [
  'lot north edge',
  'lot south edge',
  'lot east edge',
  'lot west edge',
] as const
export type CrossFloorFromEdge = (typeof CROSS_FLOOR_FROM_EDGES)[number]

export const CROSS_FLOOR_ALIGNS = [
  'center',
  'north',
  'south',
  'east',
  'west',
  'north-west',
  'north-east',
  'south-west',
  'south-east',
] as const
export type CrossFloorAlign = (typeof CROSS_FLOOR_ALIGNS)[number]

export const FORBIDDEN_DIRECTION_RE = /\b(left|right|front|back)\b|^(left|right|front|back)_of$/i

export function invalidDirectionError(term: string): ToolErrorResult {
  return toolError(
    'invalid_direction',
    `Direction "${term}" is not allowed.`,
    'Use only cardinal directions: north, south, east, west (e.g. north_of, "lot south edge", align: "west", or corner aligns like "north-west").',
  )
}

export function isLightWellNode(node: AnyNode | undefined): boolean {
  return node?.type === 'floor-opening' && node.metadata?.crossFloorKind === 'light_well'
}

export function getAllStairs(operations: SceneOperations): StairNode[] {
  return operations.findNodes({ type: 'stair' }) as StairNode[]
}

export function getAllLightWells(operations: SceneOperations): FloorOpeningNode[] {
  return (operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]).filter(
    isLightWellNode,
  )
}

export function getAllElevators(operations: SceneOperations): ElevatorNode[] {
  return operations.findNodes({ type: 'elevator' }) as ElevatorNode[]
}

export type NamedProjectEntity = {
  id: string
  kind: 'room' | 'stair' | 'light_well' | 'elevator'
  name: string
  floorId: string | null
  servedFloorIds?: readonly string[]
  bounds: Rect2D | null
  node: ZoneNode | StairNode | FloorOpeningNode | ElevatorNode
}

export function formatEntityKindLabel(kind: NamedProjectEntity['kind']): string {
  if (kind === 'light_well') return 'light well'
  return kind
}

export function getElevatorOuterPolygon(elevator: ElevatorNode): [number, number][] {
  const wallThickness = Math.max(elevator.shaftWallThickness ?? DEFAULT_ELEVATOR_SHAFT_WALL_M, 0.04)
  const clearW = Math.max(elevator.shaftWidth ?? elevator.width, elevator.width, 0.8)
  const clearD = Math.max(elevator.shaftDepth ?? elevator.depth, elevator.depth, 0.8)
  const halfW = clearW / 2 + wallThickness
  const halfD = clearD / 2 + wallThickness
  const corners: Array<[number, number]> = [
    [-halfW, -halfD],
    [halfW, -halfD],
    [halfW, halfD],
    [-halfW, halfD],
  ]
  return corners.map(([lx, lz]) => {
    const [rx, rz] = rotateXZ(lx, lz, elevator.rotation ?? 0)
    return [
      Number((elevator.position[0] + rx).toFixed(6)),
      Number((elevator.position[2] + rz).toFixed(6)),
    ]
  })
}

export function getElevatorOuterBounds(elevator: ElevatorNode): Rect2D {
  return polygonBounds(getElevatorOuterPolygon(elevator))
}

export function getStairBounds(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Rect2D | null {
  const aabb = stairFootprintAABB(stair, nodes)
  if (!aabb) return null
  return { minX: aabb.minX, maxX: aabb.maxX, minZ: aabb.minZ, maxZ: aabb.maxZ }
}

export function getAllNamedEntities(
  operations: SceneOperations,
  excludeNodeId?: string,
): NamedProjectEntity[] {
  const nodes = operations.getNodes()
  const entities: NamedProjectEntity[] = []

  for (const room of getAllProjectRooms(operations)) {
    if (room.id === excludeNodeId) continue
    entities.push({
      id: room.id,
      kind: 'room',
      name: room.name,
      floorId: room.parentId ?? null,
      bounds: room.polygon.length >= 3 ? polygonBounds(room.polygon) : null,
      node: room,
    })
  }

  for (const stair of getAllStairs(operations)) {
    if (stair.id === excludeNodeId) continue
    const floorId = stair.fromLevelId ?? stair.parentId ?? null
    entities.push({
      id: stair.id,
      kind: 'stair',
      name: stair.name ?? 'Stair',
      floorId,
      bounds: getStairBounds(stair, nodes),
      node: stair,
    })
  }

  for (const lw of getAllLightWells(operations)) {
    if (lw.id === excludeNodeId) continue
    entities.push({
      id: lw.id,
      kind: 'light_well',
      name: lw.name ?? 'Light Well',
      floorId: lw.parentId ?? null,
      bounds: lw.polygon.length >= 3 ? polygonBounds(lw.polygon) : null,
      node: lw,
    })
  }

  for (const elevator of getAllElevators(operations)) {
    if (elevator.id === excludeNodeId) continue
    const serviceLevels = resolveElevatorServiceLevels(elevator, nodes as Record<string, AnyNode>)
    const servedFloorIds = serviceLevels.map((l) => l.id)
    entities.push({
      id: elevator.id,
      kind: 'elevator',
      name: elevator.name ?? 'Elevator',
      floorId: elevator.fromLevelId ?? servedFloorIds[0] ?? null,
      servedFloorIds,
      bounds: getElevatorOuterBounds(elevator),
      node: elevator,
    })
  }

  return entities
}

export function validateCrossFloorName(
  rawName: string,
  kindLabel: 'Stair' | 'Light well' | 'Elevator',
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

export function findDuplicateEntityName(
  entities: readonly NamedProjectEntity[],
  candidateName: string,
  excludeNodeId?: string,
): NamedProjectEntity | undefined {
  const key = normalizeName(candidateName)
  return entities.find((e) => e.id !== excludeNodeId && normalizeName(e.name) === key)
}

export function suggestDuplicateEntityName(
  entities: readonly NamedProjectEntity[],
  rawName: string,
): string {
  const used = new Set(entities.map((e) => normalizeName(e.name)))
  const baseMatch = /^(.*?)\s+(\d+)$/.exec(rawName.trim())
  const base = baseMatch ? baseMatch[1]! : rawName.trim()
  let n = baseMatch ? Number(baseMatch[2]) + 1 : 2
  while (used.has(normalizeName(`${base} ${n}`))) {
    n++
  }
  return `${base} ${n}`
}

export function generateDefaultEntityName(
  entities: readonly NamedProjectEntity[],
  prefix: 'Stair' | 'Light Well' | 'Elevator',
): string {
  const used = new Set(entities.map((e) => normalizeName(e.name)))
  let n = 1
  while (used.has(normalizeName(`${prefix} ${n}`))) {
    n++
  }
  return `${prefix} ${n}`
}

export function normalizeCornerAlign(rawAlign: string): string {
  const trimmed = rawAlign.trim().toLowerCase()
  switch (trimmed) {
    case 'northwest':
      return 'north-west'
    case 'northeast':
      return 'north-east'
    case 'southwest':
      return 'south-west'
    case 'southeast':
      return 'south-east'
    default:
      return trimmed
  }
}

export function isHorizontalAnchor(bss: Record<string, unknown>): boolean {
  return (
    bss.north_of !== undefined ||
    bss.south_of !== undefined ||
    bss.from === 'lot north edge' ||
    bss.from === 'lot south edge'
  )
}

export function isVerticalAnchor(bss: Record<string, unknown>): boolean {
  return (
    bss.east_of !== undefined ||
    bss.west_of !== undefined ||
    bss.from === 'lot east edge' ||
    bss.from === 'lot west edge'
  )
}

export function validateCommonAnchorAndAlign(
  normalized: Record<string, unknown>,
): { ok: true } | { ok: false; error: ToolErrorResult } {
  if (typeof normalized.from === 'string') {
    if (FORBIDDEN_DIRECTION_RE.test(normalized.from)) {
      return { ok: false, error: invalidDirectionError(normalized.from) }
    }
    normalized.from = normalized.from.trim().toLowerCase()
  }

  if (normalized.align !== undefined) {
    if (typeof normalized.align !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${String(normalized.align)}".`,
          'Use one of: "center", "north", "south", "east", "west", "north-west", "north-east", "south-west", "south-east".',
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(normalized.align)) {
      return { ok: false, error: invalidDirectionError(normalized.align) }
    }
    normalized.align = normalizeCornerAlign(normalized.align)
  }

  for (const key of CROSS_FLOOR_REF_KEYS) {
    if (normalized[key] !== undefined) {
      if (typeof normalized[key] !== 'string' || normalized[key].trim().length === 0) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${key}" must be a non-empty name.`,
            `Pass the name of an existing room, stair, light well, or elevator for "${key}".`,
          ),
        }
      }
      normalized[key] = normalized[key].trim()
    }
  }

  const anchors = CROSS_FLOOR_ANCHOR_KEYS.filter((key) => normalized[key] !== undefined)
  if (anchors.length === 0) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss is missing a primary placement anchor.',
        'Include exactly one of: in, north_of, south_of, east_of, west_of, from, or above.',
      ),
    }
  }
  if (anchors.length > 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Conflicting placement anchors in bss: ${anchors.join(', ')}.`,
        'Use only one primary placement anchor: in, north_of, south_of, east_of, west_of, from, or above.',
      ),
    }
  }

  if (normalized.from !== undefined) {
    if (!CROSS_FLOOR_FROM_EDGES.includes(normalized.from as CrossFloorFromEdge)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Invalid "from" edge "${String(normalized.from)}".`,
          'Use one of: "lot north edge", "lot south edge", "lot east edge", "lot west edge".',
        ),
      }
    }
  }

  if (normalized.gap !== undefined) {
    if (
      typeof normalized.gap !== 'number' ||
      !Number.isFinite(normalized.gap) ||
      normalized.gap < 0
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Invalid gap (${String(normalized.gap)}).`,
          'Pass gap as a non-negative number in meters (e.g. 0 or 0.5).',
        ),
      }
    }
    const roundedGap = roundToGrid(normalized.gap)
    if (roundedGap > 0 && normalized.above !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          'gap cannot be combined with "above".',
          'Remove gap when aligning with "above", or set gap to 0.',
        ),
      }
    }
    normalized.gap = roundedGap
  }

  if (normalized.align !== undefined) {
    const align = normalized.align as string
    if (!CROSS_FLOOR_ALIGNS.includes(align as CrossFloorAlign)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${align}".`,
          'Use "center", "north", "south", "east", "west", or a corner ("north-west", "north-east", "south-west", "south-east").',
        ),
      }
    }
    if (normalized.above !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          'align cannot be combined with "above".',
          'Remove align when aligning directly with an object below via "above".',
        ),
      }
    }
    if (isHorizontalAnchor(normalized)) {
      if (align !== 'west' && align !== 'east' && align !== 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `align "${align}" is incompatible with north/south placement.`,
            'Use align "west", "east", or "center" along a north/south edge.',
          ),
        }
      }
    } else if (isVerticalAnchor(normalized)) {
      if (align !== 'north' && align !== 'south' && align !== 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `align "${align}" is incompatible with east/west placement.`,
            'Use align "north", "south", or "center" along an east/west edge.',
          ),
        }
      }
    }
  }

  if (
    normalized.in !== undefined &&
    (normalized.align === undefined || normalized.align === 'center') &&
    typeof normalized.gap === 'number' &&
    normalized.gap > 0
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'gap > 0 with "in" requires an edge or corner align.',
        'Specify align ("north", "south", "east", "west", or a corner) when using gap inside a room.',
      ),
    }
  }

  return { ok: true }
}

function entityIsOnFloor(entity: NamedProjectEntity, floorId: string): boolean {
  if (entity.servedFloorIds && entity.servedFloorIds.length > 0) {
    return entity.servedFloorIds.includes(floorId)
  }
  return entity.floorId === floorId
}

function unknownAnchorRefError(
  refName: string,
  candidates: readonly NamedProjectEntity[],
  contextHint?: string,
): ToolErrorResult {
  const names = candidates.map((e) => e.name)
  const closest = findClosestNames(refName, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available targets: ${names.map((n) => `"${n}"`).join(', ')}.`
        : (contextHint ?? 'Create the referenced room, stair, light well, or elevator first.')
  return toolError(
    'unknown_name',
    `No room, stair, light well, or elevator has the name "${refName}".`,
    fix,
  )
}

export type ResolvedCrossFloorAnchor = {
  kind: CrossFloorAnchorKey
  targetEntity?: NamedProjectEntity
  belowEntity?: NamedProjectEntity
  defaultAlign?: CrossFloorAlign
}

/**
 * Resolve the anchor reference (`in`, `*_of`, `from`, `above`) without computing the final rectangle yet,
 * so `above` inheritance of stair dimensions or light well dimensions can run before sizing.
 */
export function resolveCrossFloorAnchor(params: {
  bss: {
    in?: string
    north_of?: string
    south_of?: string
    east_of?: string
    west_of?: string
    from?: CrossFloorFromEdge
    above?: string
  }
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  allEntities: readonly NamedProjectEntity[]
}): { ok: true; anchor: ResolvedCrossFloorAnchor } | { ok: false; error: ToolErrorResult } {
  const { bss, targetFloor, orderedFloors, allEntities } = params
  const sameFloorEntities = allEntities.filter((e) => entityIsOnFloor(e, targetFloor.id))

  if (bss.in !== undefined) {
    const key = normalizeName(bss.in)
    const match = sameFloorEntities.find((e) => normalizeName(e.name) === key)
    if (!match) {
      const elsewhere = allEntities.find((e) => normalizeName(e.name) === key)
      if (elsewhere) {
        if (elsewhere.kind !== 'room') {
          return {
            ok: false,
            error: toolError(
              'invalid_placement',
              `"in" must reference a room, not ${elsewhere.kind === 'elevator' ? 'an elevator' : `a ${formatEntityKindLabel(elsewhere.kind)}`} ("${elsewhere.name}").`,
              'Pass a room name on the target floor for "in", or use north_of/south_of/east_of/west_of.',
            ),
          }
        }
        const otherFloor = orderedFloors.find((f) => f.id === elsewhere.floorId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Room "${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
            `Place this object inside a room on ${getFloorLabel(targetFloor)}, or use "above" for an object on the floor below.`,
          ),
        }
      }
      const sameFloorRooms = sameFloorEntities.filter((e) => e.kind === 'room')
      return {
        ok: false,
        error: unknownAnchorRefError(
          bss.in,
          sameFloorRooms,
          `Create room "${bss.in}" on ${getFloorLabel(targetFloor)} first.`,
        ),
      }
    }
    if (match.kind !== 'room') {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"in" must reference a room, not ${match.kind === 'elevator' ? 'an elevator' : `a ${formatEntityKindLabel(match.kind)}`} ("${match.name}").`,
          'Use a room name for "in", or use north_of/south_of/east_of/west_of.',
        ),
      }
    }
    return {
      ok: true,
      anchor: { kind: 'in', targetEntity: match, defaultAlign: 'center' },
    }
  }

  const sideRef = bss.north_of ?? bss.south_of ?? bss.east_of ?? bss.west_of
  if (sideRef !== undefined) {
    const sideKey: CrossFloorAnchorKey =
      bss.north_of !== undefined
        ? 'north_of'
        : bss.south_of !== undefined
          ? 'south_of'
          : bss.east_of !== undefined
            ? 'east_of'
            : 'west_of'
    const key = normalizeName(sideRef)
    const match = sameFloorEntities.find((e) => normalizeName(e.name) === key)
    if (!match) {
      const elsewhere = allEntities.find((e) => normalizeName(e.name) === key)
      if (elsewhere) {
        const otherFloor = orderedFloors.find((f) => f.id === elsewhere.floorId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
            `Reference an object on ${getFloorLabel(targetFloor)}, or use "above" for an object on the floor below.`,
          ),
        }
      }
      return {
        ok: false,
        error: unknownAnchorRefError(
          sideRef,
          sameFloorEntities,
          `Create "${sideRef}" on ${getFloorLabel(targetFloor)} first.`,
        ),
      }
    }
    return {
      ok: true,
      anchor: {
        kind: sideKey,
        targetEntity: match,
        defaultAlign: sideKey === 'north_of' || sideKey === 'south_of' ? 'west' : 'north',
      },
    }
  }

  if (bss.from !== undefined) {
    return {
      ok: true,
      anchor: {
        kind: 'from',
        defaultAlign:
          bss.from === 'lot north edge' || bss.from === 'lot south edge' ? 'west' : 'north',
      },
    }
  }

  // bss.above
  const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
  if (targetFloorIdx <= 0) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Cannot use "above" on ${getFloorLabel(targetFloor)} because there is no floor below it.`,
        'Use in, *_of, or from on floor 0, or place on floor 1 or higher.',
      ),
    }
  }
  const lowerFloor = orderedFloors[targetFloorIdx - 1]!
  const lowerEntities = allEntities.filter((e) => entityIsOnFloor(e, lowerFloor.id))
  const refName = bss.above!
  const refKey = normalizeName(refName)
  const below = lowerEntities.find((e) => normalizeName(e.name) === refKey)
  if (!below) {
    const elsewhere = allEntities.find((e) => normalizeName(e.name) === refKey)
    if (elsewhere) {
      const otherFloor = orderedFloors.find((f) => f.id === elsewhere.floorId)
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(lowerFloor)} directly below.`,
          lowerEntities.length > 0
            ? `Use an object on ${getFloorLabel(lowerFloor)}: ${lowerEntities.map((e) => `"${e.name}"`).join(', ')}.`
            : `Create "${refName}" on ${getFloorLabel(lowerFloor)} first.`,
        ),
      }
    }
    return {
      ok: false,
      error: unknownAnchorRefError(
        refName,
        lowerEntities,
        `Create "${refName}" on ${getFloorLabel(lowerFloor)} first.`,
      ),
    }
  }

  return {
    ok: true,
    anchor: { kind: 'above', belowEntity: below },
  }
}

function alignAlongX(spanMinX: number, spanMaxX: number, w: number, align: CrossFloorAlign) {
  if (align === 'east' || align === 'north-east' || align === 'south-east') {
    const rx = roundToGrid(spanMaxX)
    return [roundToGrid(rx - w), rx] as const
  }
  if (align === 'center' || align === 'north' || align === 'south') {
    const cx = (spanMinX + spanMaxX) / 2
    const lx = roundToGrid(cx - w / 2)
    return [lx, roundToGrid(lx + w)] as const
  }
  const lx = roundToGrid(spanMinX)
  return [lx, roundToGrid(lx + w)] as const
}

function alignAlongZ(spanMinZ: number, spanMaxZ: number, d: number, align: CrossFloorAlign) {
  if (align === 'south' || align === 'south-west' || align === 'south-east') {
    const bz = roundToGrid(spanMaxZ)
    return [roundToGrid(bz - d), bz] as const
  }
  if (align === 'center' || align === 'west' || align === 'east') {
    const cz = (spanMinZ + spanMaxZ) / 2
    const tz = roundToGrid(cz - d / 2)
    return [tz, roundToGrid(tz + d)] as const
  }
  const tz = roundToGrid(spanMinZ)
  return [tz, roundToGrid(tz + d)] as const
}

/**
 * Resolve final 2D bounding box `[minX, maxX, minZ, maxZ]` for a stair or light well.
 */
export function resolveCrossFloorRect(params: {
  anchor: ResolvedCrossFloorAnchor
  width: number | 'full'
  depth: number | 'full'
  fromEdge?: CrossFloorFromEdge
  align?: CrossFloorAlign
  gap?: number
  lotBounds: LotBounds
}):
  | { ok: true; rect: Rect2D; appliedAlign?: CrossFloorAlign }
  | { ok: false; error: ToolErrorResult } {
  const { anchor, width, depth, fromEdge, align, gap = 0, lotBounds } = params
  const fullMinX = lotBounds.innerMinX
  const fullMaxX = lotBounds.innerMaxX
  const fullMinZ = lotBounds.innerMinZ
  const fullMaxZ = lotBounds.innerMaxZ

  let minX = 0
  let maxX = 0
  let minZ = 0
  let maxZ = 0
  let appliedAlign: CrossFloorAlign | undefined = align

  if (anchor.kind === 'in') {
    const room = anchor.targetEntity!
    if (!room.bounds) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Room "${room.name}" has no valid geometry.`,
          'Update or recreate the room first.',
        ),
      }
    }
    const rb = room.bounds
    const resolvedAlign: CrossFloorAlign = align ?? 'center'
    appliedAlign = resolvedAlign

    const innerMinX =
      resolvedAlign === 'west' || resolvedAlign === 'north-west' || resolvedAlign === 'south-west'
        ? rb.minX + gap
        : rb.minX
    const innerMaxX =
      resolvedAlign === 'east' || resolvedAlign === 'north-east' || resolvedAlign === 'south-east'
        ? rb.maxX - gap
        : rb.maxX
    const innerMinZ =
      resolvedAlign === 'north' || resolvedAlign === 'north-west' || resolvedAlign === 'north-east'
        ? rb.minZ + gap
        : rb.minZ
    const innerMaxZ =
      resolvedAlign === 'south' || resolvedAlign === 'south-west' || resolvedAlign === 'south-east'
        ? rb.maxZ - gap
        : rb.maxZ

    if (width === 'full') {
      minX = roundToGrid(rb.minX)
      maxX = roundToGrid(rb.maxX)
    } else {
      ;[minX, maxX] = alignAlongX(innerMinX, innerMaxX, width, resolvedAlign)
    }

    if (depth === 'full') {
      minZ = roundToGrid(rb.minZ)
      maxZ = roundToGrid(rb.maxZ)
    } else {
      ;[minZ, maxZ] = alignAlongZ(innerMinZ, innerMaxZ, depth, resolvedAlign)
    }
  } else if (anchor.kind === 'from') {
    if (fromEdge === 'lot north edge' || fromEdge === 'lot south edge') {
      const resolvedAlign: CrossFloorAlign = align ?? 'west'
      appliedAlign = resolvedAlign
      if (width === 'full') {
        minX = roundToGrid(fullMinX)
        maxX = roundToGrid(fullMaxX)
      } else {
        ;[minX, maxX] = alignAlongX(fullMinX, fullMaxX, width, resolvedAlign)
      }
      if (fromEdge === 'lot south edge') {
        maxZ = gap === 0 ? roundToGrid(fullMaxZ) : roundToGrid(lotBounds.maxZ - gap)
        minZ = depth === 'full' ? roundToGrid(fullMinZ) : roundToGrid(maxZ - depth)
      } else {
        minZ = gap === 0 ? roundToGrid(fullMinZ) : roundToGrid(lotBounds.minZ + gap)
        maxZ = depth === 'full' ? roundToGrid(fullMaxZ) : roundToGrid(minZ + depth)
      }
    } else {
      const resolvedAlign: CrossFloorAlign = align ?? 'north'
      appliedAlign = resolvedAlign
      if (depth === 'full') {
        minZ = roundToGrid(fullMinZ)
        maxZ = roundToGrid(fullMaxZ)
      } else {
        ;[minZ, maxZ] = alignAlongZ(fullMinZ, fullMaxZ, depth, resolvedAlign)
      }
      if (fromEdge === 'lot west edge') {
        minX = gap === 0 ? roundToGrid(fullMinX) : roundToGrid(lotBounds.minX + gap)
        maxX = width === 'full' ? roundToGrid(fullMaxX) : roundToGrid(minX + width)
      } else {
        maxX = gap === 0 ? roundToGrid(fullMaxX) : roundToGrid(lotBounds.maxX - gap)
        minX = width === 'full' ? roundToGrid(fullMinX) : roundToGrid(maxX - width)
      }
    }
  } else if (anchor.kind === 'above') {
    const below = anchor.belowEntity!
    if (!below.bounds) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"${below.name}" has no valid plan bounds to align above.`,
          'Recreate or update the referenced object below first.',
        ),
      }
    }
    const bb = below.bounds
    if (width === 'full') {
      minX = roundToGrid(fullMinX)
      maxX = roundToGrid(fullMaxX)
    } else {
      const cx = (bb.minX + bb.maxX) / 2
      minX = roundToGrid(cx - width / 2)
      maxX = roundToGrid(minX + width)
    }
    if (depth === 'full') {
      minZ = roundToGrid(fullMinZ)
      maxZ = roundToGrid(fullMaxZ)
    } else {
      const cz = (bb.minZ + bb.maxZ) / 2
      minZ = roundToGrid(cz - depth / 2)
      maxZ = roundToGrid(minZ + depth)
    }
  } else {
    const target = anchor.targetEntity!
    if (!target.bounds) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"${target.name}" has no valid geometry.`,
          'Update or recreate the referenced object first.',
        ),
      }
    }
    const tb = target.bounds
    if (anchor.kind === 'north_of' || anchor.kind === 'south_of') {
      const resolvedAlign: CrossFloorAlign = align ?? 'west'
      appliedAlign = resolvedAlign
      if (width === 'full') {
        minX = roundToGrid(fullMinX)
        maxX = roundToGrid(fullMaxX)
      } else {
        ;[minX, maxX] = alignAlongX(tb.minX, tb.maxX, width, resolvedAlign)
      }
      if (anchor.kind === 'north_of') {
        maxZ = roundToGrid(tb.minZ - gap)
        minZ = depth === 'full' ? roundToGrid(fullMinZ) : roundToGrid(maxZ - depth)
      } else {
        minZ = roundToGrid(tb.maxZ + gap)
        maxZ = depth === 'full' ? roundToGrid(fullMaxZ) : roundToGrid(minZ + depth)
      }
    } else {
      const resolvedAlign: CrossFloorAlign = align ?? 'north'
      appliedAlign = resolvedAlign
      if (depth === 'full') {
        minZ = roundToGrid(fullMinZ)
        maxZ = roundToGrid(fullMaxZ)
      } else {
        ;[minZ, maxZ] = alignAlongZ(tb.minZ, tb.maxZ, depth, resolvedAlign)
      }
      if (anchor.kind === 'east_of') {
        minX = roundToGrid(tb.maxX + gap)
        maxX = width === 'full' ? roundToGrid(fullMaxX) : roundToGrid(minX + width)
      } else {
        maxX = roundToGrid(tb.minX - gap)
        minX = width === 'full' ? roundToGrid(fullMinX) : roundToGrid(maxX - width)
      }
    }
  }

  return {
    ok: true,
    rect: { minX, maxX, minZ, maxZ },
    appliedAlign,
  }
}

export function validateResolvedRectMinSize(
  rect: Rect2D,
  minSize: number,
  label: string,
): { ok: true; width: number; depth: number } | { ok: false; error: ToolErrorResult } {
  const width = roundToGrid(rect.maxX - rect.minX)
  const depth = roundToGrid(rect.maxZ - rect.minZ)
  if (width < minSize || depth < minSize) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `Resolved ${label} size (${formatNumber(width)} x ${formatNumber(depth)} m) is smaller than the minimum ${formatNumber(minSize)} m.`,
        `Adjust dimensions or gap so both width and depth are at least ${formatNumber(minSize)} m.`,
      ),
    }
  }
  return { ok: true, width, depth }
}

/**
 * Sync `metadata.bss` reference fields (`in`, `north_of`, `south_of`, `east_of`, `west_of`, `above`, `host_room`)
 * across all rooms, stairs, and light wells when any named entity is renamed from `oldName` to `newName`.
 */
export function syncRenamedEntityInCrossFloorBss(
  operations: SceneOperations,
  oldName: string,
  newName: string,
): number {
  const oldKey = normalizeName(oldName)
  if (oldKey === normalizeName(newName)) return 0

  let updatedCount = 0
  const nodesToCheck: Array<ZoneNode | StairNode | FloorOpeningNode | ElevatorNode> = [
    ...(operations.findNodes({ type: 'zone' }) as ZoneNode[]),
    ...getAllStairs(operations),
    ...getAllLightWells(operations),
    ...getAllElevators(operations),
  ]

  for (const node of nodesToCheck) {
    const rawBss = node.metadata?.bss
    if (!isPlainObject(rawBss)) continue
    let changed = false
    const nextBss: Record<string, unknown> = { ...rawBss }
    for (const key of ALL_CROSS_FLOOR_REF_KEYS) {
      const val = nextBss[key]
      if (typeof val === 'string' && normalizeName(val) === oldKey) {
        nextBss[key] = newName
        changed = true
      }
    }
    if (changed) {
      operations.updateNode(node.id, {
        metadata: { ...node.metadata, bss: nextBss },
      })
      updatedCount++
    }
  }
  return updatedCount
}
