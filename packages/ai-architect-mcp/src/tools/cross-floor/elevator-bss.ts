import {
  type ElevatorDoorStyle,
  ElevatorDoorStyle as ElevatorDoorStyleSchema,
  type ElevatorNode,
  type ElevatorShaftStyle,
  ElevatorShaftStyle as ElevatorShaftStyleSchema,
  type LevelNode,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import {
  DEFAULT_ELEVATOR_SHAFT_WALL_M,
  DEFAULT_ELEVATOR_SIZE_M,
  ELEVATOR_MIN_SIZE_M,
  formatNumber,
  LOT_MAX_M,
  roundToGrid,
} from '../../helpers/units'
import {
  type FloorTarget,
  getFloorLabel,
  getTopStandardFloor,
  isAiArchitectRoofFloor,
  resolveFloorTarget,
  unknownFloorError,
} from '../floors/helpers'
import { isPlainObject, type LotBounds } from '../rooms/bss'
import {
  CARDINAL_DIRECTIONS,
  type CardinalDirection,
  CROSS_FLOOR_ANCHOR_KEYS,
  type CrossFloorAlign,
  type CrossFloorFromEdge,
  FORBIDDEN_DIRECTION_RE,
  getElevatorOuterBounds,
  invalidDirectionError,
  type NamedProjectEntity,
  resolveCrossFloorAnchor,
  resolveCrossFloorRect,
  validateCommonAnchorAndAlign,
} from './anchor'

export const ELEVATOR_SHAFT_STYLES = ElevatorShaftStyleSchema.options
export const ELEVATOR_DOOR_STYLES = ElevatorDoorStyleSchema.options

export type ElevatorBssObject = {
  in?: string
  north_of?: string
  south_of?: string
  east_of?: string
  west_of?: string
  from?: CrossFloorFromEdge
  above?: string
  align?: CrossFloorAlign
  gap?: number
  from_floor: number
  to_floor: FloorTarget
  skip_floors?: FloorTarget[]
  width: number
  depth: number
  door_facing: CardinalDirection
  shaft_style: ElevatorShaftStyle
  door_style: ElevatorDoorStyle
}

export const ElevatorBssInputSchema = z
  .object({
    in: z.string().optional().describe('Place inside an existing room on from_floor.'),
    north_of: z
      .string()
      .optional()
      .describe(
        'Place touching the north side of a room, stair, light well, or elevator on from_floor.',
      ),
    south_of: z
      .string()
      .optional()
      .describe(
        'Place touching the south side of a room, stair, light well, or elevator on from_floor.',
      ),
    east_of: z
      .string()
      .optional()
      .describe(
        'Place touching the east side of a room, stair, light well, or elevator on from_floor.',
      ),
    west_of: z
      .string()
      .optional()
      .describe(
        'Place touching the west side of a room, stair, light well, or elevator on from_floor.',
      ),
    from: z
      .string()
      .optional()
      .describe(
        'Place relative to a lot edge: "lot north edge", "lot south edge", "lot east edge", or "lot west edge".',
      ),
    above: z
      .string()
      .optional()
      .describe(
        'Align above a room, stair, light well, or elevator on the floor below from_floor.',
      ),
    align: z
      .string()
      .optional()
      .describe(
        'Alignment: "center", "north", "south", "east", "west", or corner ("north-west", "north-east", "south-west", "south-east" inside a room).',
      ),
    gap: z
      .number()
      .optional()
      .describe('Clear gap in meters from the anchor (>= 0). Defaults to 0.'),
    from_floor: z
      .union([z.number().int(), z.literal('roof')])
      .optional()
      .describe('Starting standard floor index (0, 1, ...). Defaults to 0. "roof" is not allowed.'),
    to_floor: z
      .union([z.number().int(), z.literal('roof')])
      .optional()
      .describe(
        'Top served floor index (1, 2, ...) or "roof", higher than from_floor. Defaults to the topmost standard floor (or roof if only 2 floors).',
      ),
    skip_floors: z
      .array(z.union([z.number().int(), z.literal('roof')]))
      .optional()
      .describe('Optional list of floors within the range where the elevator doors do not open.'),
    width: z
      .number()
      .optional()
      .describe(
        'Outer shaft east-west width in meters (>= 1.0, rounded to 0.05). Defaults to 1.5.',
      ),
    depth: z
      .number()
      .optional()
      .describe(
        'Outer shaft north-south depth in meters (>= 1.0, rounded to 0.05). Defaults to 1.5.',
      ),
    door_facing: z
      .string()
      .describe('Compass direction the elevator door faces: "north", "south", "east", or "west".'),
    shaft_style: z
      .string()
      .optional()
      .describe('Shaft enclosure style: "solid" (default) or "glass".'),
    door_style: z
      .string()
      .optional()
      .describe(
        'Door opening style: "center-opening" (default), "single-left", or "single-right".',
      ),
  })
  .passthrough()

const VALID_ELEVATOR_BSS_KEYS = new Set<string>([
  ...CROSS_FLOOR_ANCHOR_KEYS,
  'align',
  'gap',
  'from_floor',
  'to_floor',
  'skip_floors',
  'width',
  'depth',
  'door_facing',
  'shaft_style',
  'door_style',
])

const DOOR_FACING_TO_ROTATION: Record<CardinalDirection, number> = {
  north: 0,
  west: Math.PI / 2,
  south: Math.PI,
  east: -Math.PI / 2,
}

export function doorFacingToRotationRad(facing: CardinalDirection): number {
  return DOOR_FACING_TO_ROTATION[facing]
}

export function rotationRadToDoorFacing(rotationRad: number): CardinalDirection {
  const deg = (((Math.round((rotationRad * 180) / Math.PI / 90) * 90) % 360) + 360) % 360
  switch (deg) {
    case 0:
      return 'north'
    case 90:
      return 'west'
    case 180:
      return 'south'
    case 270:
      return 'east'
    default:
      return 'north'
  }
}

function isCardinalDirection(value: string): value is CardinalDirection {
  return (CARDINAL_DIRECTIONS as readonly string[]).includes(value)
}

function formatFloorTarget(target: FloorTarget): string {
  return target === 'roof' ? '"roof"' : String(target)
}

function floorNodeToTarget(floor: LevelNode): FloorTarget {
  return isAiArchitectRoofFloor(floor) ? 'roof' : floor.level
}

export type ElevatorBssPreValidation = {
  raw: Record<string, unknown>
  fromFloor: number
  fromFloorProvided: boolean
  toFloor?: FloorTarget
  skipFloors?: FloorTarget[]
  width: number
  widthProvided: boolean
  depth: number
  depthProvided: boolean
  doorFacing: CardinalDirection
  shaftStyle: ElevatorShaftStyle
  shaftStyleProvided: boolean
  doorStyle: ElevatorDoorStyle
  doorStyleProvided: boolean
  align?: CrossFloorAlign
  gap?: number
}

export function preValidateElevatorBss(
  rawInput: unknown,
): { ok: true; data: ElevatorBssPreValidation } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        'bss must be a JSON object.',
        'Pass a bss object with door_facing and a placement anchor (e.g. {"in":"Core Hall","door_facing":"south"}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (FORBIDDEN_DIRECTION_RE.test(key)) {
      return { ok: false, error: invalidDirectionError(key) }
    }
    if (!VALID_ELEVATOR_BSS_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid elevator bss keys: ${[...VALID_ELEVATOR_BSS_KEYS].join(', ')}.`,
        ),
      }
    }
  }

  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawInput)) {
    if (value !== undefined) normalized[key] = value
  }

  const commonCheck = validateCommonAnchorAndAlign(normalized)
  if (!commonCheck.ok) return commonCheck

  if (normalized.door_facing === undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        'Missing required "door_facing" direction in elevator bss.',
        'Pass door_facing as "north", "south", "east", or "west".',
      ),
    }
  }
  if (typeof normalized.door_facing !== 'string') {
    return {
      ok: false,
      error: toolError(
        'invalid_direction',
        `Invalid door_facing "${String(normalized.door_facing)}".`,
        'Use one of: "north", "south", "east", "west".',
      ),
    }
  }
  const trimmedFacing = normalized.door_facing.trim()
  if (FORBIDDEN_DIRECTION_RE.test(trimmedFacing)) {
    return { ok: false, error: invalidDirectionError(trimmedFacing) }
  }
  const lowerFacing = trimmedFacing.toLowerCase()
  if (!isCardinalDirection(lowerFacing)) {
    return {
      ok: false,
      error: toolError(
        'invalid_direction',
        `Invalid door_facing direction "${normalized.door_facing}".`,
        'Use only cardinal directions: "north", "south", "east", "west".',
      ),
    }
  }

  const fromFloorProvided = normalized.from_floor !== undefined
  let fromFloor = 0
  if (fromFloorProvided) {
    if (normalized.from_floor === 'roof') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          'An elevator cannot start on the roof floor.',
          'Pass a standard floor index (0, 1, ...) as "from_floor".',
        ),
      }
    }
    if (
      typeof normalized.from_floor !== 'number' ||
      !Number.isInteger(normalized.from_floor) ||
      normalized.from_floor < 0
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid from_floor (${String(normalized.from_floor)}).`,
          'Pass from_floor as a non-negative integer (e.g. 0, 1).',
        ),
      }
    }
    fromFloor = normalized.from_floor
  }

  let toFloor: FloorTarget | undefined
  if (normalized.to_floor !== undefined) {
    if (normalized.to_floor === 'roof') {
      toFloor = 'roof'
    } else if (
      typeof normalized.to_floor === 'number' &&
      Number.isInteger(normalized.to_floor) &&
      normalized.to_floor >= 0
    ) {
      toFloor = normalized.to_floor
    } else {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid to_floor (${String(normalized.to_floor)}).`,
          'Pass to_floor as a floor index (1, 2, ...) or "roof".',
        ),
      }
    }
  }

  let skipFloors: FloorTarget[] | undefined
  if (normalized.skip_floors !== undefined) {
    if (!Array.isArray(normalized.skip_floors)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          'skip_floors must be an array of floor indices or "roof".',
          'Pass skip_floors as an array like [1] or [1, 2].',
        ),
      }
    }
    skipFloors = []
    for (const item of normalized.skip_floors) {
      if (item === 'roof') {
        skipFloors.push('roof')
      } else if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
        skipFloors.push(item)
      } else {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid entry "${String(item)}" in skip_floors.`,
            'Each entry in skip_floors must be a non-negative floor index or "roof".',
          ),
        }
      }
    }
  }

  const widthProvided = normalized.width !== undefined
  let width = DEFAULT_ELEVATOR_SIZE_M
  if (widthProvided) {
    if (
      typeof normalized.width !== 'number' ||
      !Number.isFinite(normalized.width) ||
      normalized.width < ELEVATOR_MIN_SIZE_M ||
      normalized.width > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Elevator width (${String(normalized.width)} m) must be between ${formatNumber(ELEVATOR_MIN_SIZE_M)} m and ${formatNumber(LOT_MAX_M)} m.`,
          `Pass width >= ${formatNumber(ELEVATOR_MIN_SIZE_M)} m (rounded to 0.05 m).`,
        ),
      }
    }
    width = roundToGrid(normalized.width)
  }

  const depthProvided = normalized.depth !== undefined
  let depth = DEFAULT_ELEVATOR_SIZE_M
  if (depthProvided) {
    if (
      typeof normalized.depth !== 'number' ||
      !Number.isFinite(normalized.depth) ||
      normalized.depth < ELEVATOR_MIN_SIZE_M ||
      normalized.depth > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Elevator depth (${String(normalized.depth)} m) must be between ${formatNumber(ELEVATOR_MIN_SIZE_M)} m and ${formatNumber(LOT_MAX_M)} m.`,
          `Pass depth >= ${formatNumber(ELEVATOR_MIN_SIZE_M)} m (rounded to 0.05 m).`,
        ),
      }
    }
    depth = roundToGrid(normalized.depth)
  }

  const shaftStyleProvided = normalized.shaft_style !== undefined
  let shaftStyle: ElevatorShaftStyle = 'solid'
  if (shaftStyleProvided) {
    if (typeof normalized.shaft_style !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid shaft_style "${String(normalized.shaft_style)}".`,
          `Use one of: ${ELEVATOR_SHAFT_STYLES.join(', ')}.`,
        ),
      }
    }
    const parsed = ElevatorShaftStyleSchema.safeParse(normalized.shaft_style.trim().toLowerCase())
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown shaft_style "${normalized.shaft_style}".`,
          `Use one of: ${ELEVATOR_SHAFT_STYLES.join(', ')}.`,
        ),
      }
    }
    shaftStyle = parsed.data
  }

  const doorStyleProvided = normalized.door_style !== undefined
  let doorStyle: ElevatorDoorStyle = 'center-opening'
  if (doorStyleProvided) {
    if (typeof normalized.door_style !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid door_style "${String(normalized.door_style)}".`,
          `Use one of: ${ELEVATOR_DOOR_STYLES.join(', ')}.`,
        ),
      }
    }
    const parsed = ElevatorDoorStyleSchema.safeParse(normalized.door_style.trim().toLowerCase())
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown door_style "${normalized.door_style}".`,
          `Use one of: ${ELEVATOR_DOOR_STYLES.join(', ')}.`,
        ),
      }
    }
    doorStyle = parsed.data
  }

  return {
    ok: true,
    data: {
      raw: normalized,
      fromFloor,
      fromFloorProvided,
      toFloor,
      skipFloors,
      width,
      widthProvided,
      depth,
      depthProvided,
      doorFacing: lowerFacing,
      shaftStyle,
      shaftStyleProvided,
      doorStyle,
      doorStyleProvided,
      align: normalized.align as CrossFloorAlign | undefined,
      gap: typeof normalized.gap === 'number' ? normalized.gap : undefined,
    },
  }
}

export type ResolvedElevatorPlan = {
  bss: ElevatorBssObject
  x: number
  z: number
  rotationRad: number
  clearWidth: number
  clearDepth: number
  doorWidth: number
  fromFloor: LevelNode
  toFloor: LevelNode
  skipFloors: LevelNode[]
  defaultsUsed: string[]
}

export function resolveElevatorBssAndPlacement(params: {
  pre: ElevatorBssPreValidation
  lotBounds: LotBounds
  orderedFloors: readonly LevelNode[]
  allEntities: readonly NamedProjectEntity[]
}): { ok: true; plan: ResolvedElevatorPlan } | { ok: false; error: ToolErrorResult } {
  const { pre, lotBounds, orderedFloors, allEntities } = params

  const fromFloor = resolveFloorTarget(orderedFloors, pre.fromFloor)
  if (!fromFloor) {
    return { ok: false, error: unknownFloorError(orderedFloors, pre.fromFloor) }
  }
  const fromIdx = orderedFloors.findIndex((f) => f.id === fromFloor.id)

  const defaultsUsed: string[] = []
  let toFloor: LevelNode
  if (pre.toFloor !== undefined) {
    const resolvedTo = resolveFloorTarget(orderedFloors, pre.toFloor)
    if (!resolvedTo) {
      return { ok: false, error: unknownFloorError(orderedFloors, pre.toFloor) }
    }
    const toIdx = orderedFloors.findIndex((f) => f.id === resolvedTo.id)
    if (toIdx <= fromIdx) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `to_floor (${formatFloorTarget(pre.toFloor)}) must be higher than from_floor (${pre.fromFloor}).`,
          `Choose a floor above ${getFloorLabel(fromFloor)} for to_floor.`,
        ),
      }
    }
    toFloor = resolvedTo
  } else {
    const topStandard = getTopStandardFloor(orderedFloors)
    const topStandardIdx = topStandard
      ? orderedFloors.findIndex((f) => f.id === topStandard.id)
      : -1
    if (topStandard && topStandardIdx > fromIdx) {
      toFloor = topStandard
    } else if (orderedFloors.length - 1 > fromIdx) {
      toFloor = orderedFloors.at(-1)!
    } else {
      return {
        ok: false,
        error: toolError(
          'unknown_floor',
          `No floor exists above ${getFloorLabel(fromFloor)} for the elevator to serve.`,
          `Call add_floor first to add a floor above ${getFloorLabel(fromFloor)}.`,
        ),
      }
    }
    defaultsUsed.push(`to_floor = ${formatFloorTarget(floorNodeToTarget(toFloor))}`)
  }

  const toIdx = orderedFloors.findIndex((f) => f.id === toFloor.id)
  const skipFloors: LevelNode[] = []
  const seenSkipIds = new Set<string>()
  for (const target of pre.skipFloors ?? []) {
    const resolvedSkip = resolveFloorTarget(orderedFloors, target)
    if (!resolvedSkip) {
      return { ok: false, error: unknownFloorError(orderedFloors, target) }
    }
    const skipIdx = orderedFloors.findIndex((f) => f.id === resolvedSkip.id)
    if (skipIdx < fromIdx || skipIdx > toIdx) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Skipped floor ${formatFloorTarget(target)} is outside the elevator service range (${getFloorLabel(fromFloor)} to ${getFloorLabel(toFloor)}).`,
          'Only include floors within from_floor..to_floor in skip_floors.',
        ),
      }
    }
    if (!seenSkipIds.has(resolvedSkip.id)) {
      seenSkipIds.add(resolvedSkip.id)
      skipFloors.push(resolvedSkip)
    }
  }

  const anchorRes = resolveCrossFloorAnchor({
    bss: {
      in: pre.raw.in as string | undefined,
      north_of: pre.raw.north_of as string | undefined,
      south_of: pre.raw.south_of as string | undefined,
      east_of: pre.raw.east_of as string | undefined,
      west_of: pre.raw.west_of as string | undefined,
      from: pre.raw.from as CrossFloorFromEdge | undefined,
      above: pre.raw.above as string | undefined,
    },
    targetFloor: fromFloor,
    orderedFloors,
    allEntities,
  })
  if (!anchorRes.ok) return anchorRes

  const rectRes = resolveCrossFloorRect({
    anchor: anchorRes.anchor,
    width: pre.width,
    depth: pre.depth,
    fromEdge: pre.raw.from as CrossFloorFromEdge | undefined,
    align: pre.align,
    gap: pre.gap ?? 0,
    lotBounds,
  })
  if (!rectRes.ok) return rectRes

  const { rect, appliedAlign } = rectRes
  const x = Number(((rect.minX + rect.maxX) / 2).toFixed(6))
  const z = Number(((rect.minZ + rect.maxZ) / 2).toFixed(6))
  const rotationRad = doorFacingToRotationRad(pre.doorFacing)

  const swapAxes = pre.doorFacing === 'east' || pre.doorFacing === 'west'
  const outerLocalWidth = swapAxes ? pre.depth : pre.width
  const outerLocalDepth = swapAxes ? pre.width : pre.depth
  const clearWidth = Number((outerLocalWidth - 2 * DEFAULT_ELEVATOR_SHAFT_WALL_M).toFixed(4))
  const clearDepth = Number((outerLocalDepth - 2 * DEFAULT_ELEVATOR_SHAFT_WALL_M).toFixed(4))
  const doorWidth = Math.min(0.95, Number(Math.max(0.45, clearWidth - 0.18).toFixed(3)))

  if (!pre.fromFloorProvided) defaultsUsed.push('from_floor = 0')
  if (!pre.widthProvided) defaultsUsed.push(`width = ${formatNumber(DEFAULT_ELEVATOR_SIZE_M)} m`)
  if (!pre.depthProvided) defaultsUsed.push(`depth = ${formatNumber(DEFAULT_ELEVATOR_SIZE_M)} m`)
  if (!pre.shaftStyleProvided) defaultsUsed.push('shaft_style = solid')
  if (!pre.doorStyleProvided) defaultsUsed.push('door_style = center-opening')
  if (pre.align === undefined && appliedAlign !== undefined) {
    defaultsUsed.push(`align = ${appliedAlign}`)
  }

  const normalizedSkip =
    skipFloors.length > 0 ? skipFloors.map((f) => floorNodeToTarget(f)) : undefined

  const bss: ElevatorBssObject = {
    ...(anchorRes.anchor.kind === 'in' ? { in: anchorRes.anchor.targetEntity!.name } : {}),
    ...(anchorRes.anchor.kind === 'north_of'
      ? { north_of: anchorRes.anchor.targetEntity!.name }
      : {}),
    ...(anchorRes.anchor.kind === 'south_of'
      ? { south_of: anchorRes.anchor.targetEntity!.name }
      : {}),
    ...(anchorRes.anchor.kind === 'east_of'
      ? { east_of: anchorRes.anchor.targetEntity!.name }
      : {}),
    ...(anchorRes.anchor.kind === 'west_of'
      ? { west_of: anchorRes.anchor.targetEntity!.name }
      : {}),
    ...(anchorRes.anchor.kind === 'from' ? { from: pre.raw.from as CrossFloorFromEdge } : {}),
    ...(anchorRes.anchor.kind === 'above' ? { above: anchorRes.anchor.belowEntity!.name } : {}),
    ...(appliedAlign !== undefined ? { align: appliedAlign } : {}),
    ...(pre.gap !== undefined && pre.gap > 0 ? { gap: pre.gap } : {}),
    from_floor: pre.fromFloor,
    to_floor: floorNodeToTarget(toFloor),
    ...(normalizedSkip ? { skip_floors: normalizedSkip } : {}),
    width: pre.width,
    depth: pre.depth,
    door_facing: pre.doorFacing,
    shaft_style: pre.shaftStyle,
    door_style: pre.doorStyle,
  }

  return {
    ok: true,
    plan: {
      bss,
      x,
      z,
      rotationRad,
      clearWidth,
      clearDepth,
      doorWidth,
      fromFloor,
      toFloor,
      skipFloors,
      defaultsUsed,
    },
  }
}

export function reconcileElevatorBss(
  elevator: ElevatorNode,
  orderedFloors: readonly LevelNode[],
): ElevatorBssObject {
  const floorById = new Map<string, LevelNode>(orderedFloors.map((f) => [f.id, f]))
  const bounds = getElevatorOuterBounds(elevator)
  const width = roundToGrid(bounds.maxX - bounds.minX)
  const depth = roundToGrid(bounds.maxZ - bounds.minZ)
  const doorFacing = rotationRadToDoorFacing(elevator.rotation ?? 0)
  const fromNode = elevator.fromLevelId ? floorById.get(elevator.fromLevelId) : undefined
  const toNode = elevator.toLevelId ? floorById.get(elevator.toLevelId) : undefined
  const rawBss = elevator.metadata?.bss
  const pre = isPlainObject(rawBss) ? preValidateElevatorBss(rawBss) : null
  const base = pre?.ok ? pre.data : null

  const anchorFields: Partial<ElevatorBssObject> = {}
  if (base) {
    for (const k of CROSS_FLOOR_ANCHOR_KEYS) {
      const val = base.raw[k]
      if (typeof val === 'string') {
        ;(anchorFields as Record<string, unknown>)[k] = val
      }
    }
    if (base.align !== undefined) anchorFields.align = base.align
    if (base.gap !== undefined && base.gap > 0) anchorFields.gap = base.gap
  }

  const skipFloors = (elevator.disabledLevelIds ?? [])
    .map((id) => floorById.get(id))
    .filter((f): f is LevelNode => f !== undefined)
    .map(floorNodeToTarget)

  return {
    ...anchorFields,
    from_floor: fromNode ? fromNode.level : (base?.fromFloor ?? 0),
    to_floor: toNode ? floorNodeToTarget(toNode) : (base?.toFloor ?? 1),
    ...(skipFloors.length > 0 ? { skip_floors: skipFloors } : {}),
    width,
    depth,
    door_facing: doorFacing,
    shaft_style: elevator.shaftStyle ?? 'solid',
    door_style: elevator.doorStyle ?? 'center-opening',
  }
}
