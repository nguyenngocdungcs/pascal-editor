import {
  planStairPreset,
  resolveStairTotalRise,
  resolveStairWalkingPaths,
  rotateXZ,
  stairFootprintAABB,
} from '@pascal-app/core'
import {
  type AnyNode,
  type LevelNode,
  StairNode,
  type StairRailingMode,
  StairRailingStyle,
  StairSegmentNode,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import {
  DEFAULT_STAIR_WIDTH_M,
  formatNumber,
  LOT_MAX_M,
  roundToGrid,
  STAIR_MIN_WIDTH_M,
} from '../../helpers/units'
import { isPlainObject, type LotBounds, type Rect2D } from '../rooms/bss'
import {
  CARDINAL_DIRECTIONS,
  type CardinalDirection,
  CROSS_FLOOR_ANCHOR_KEYS,
  type CrossFloorAlign,
  type CrossFloorFromEdge,
  FORBIDDEN_DIRECTION_RE,
  invalidDirectionError,
  type NamedProjectEntity,
  resolveCrossFloorAnchor,
  resolveCrossFloorRect,
  validateCommonAnchorAndAlign,
} from './anchor'

export const STAIR_LAYOUTS = ['straight', 'l', 'u'] as const
export type StairLayout = (typeof STAIR_LAYOUTS)[number]

export const STAIR_RAILINGS = [
  'both',
  'none',
  'inner',
  'outer',
  'north',
  'south',
  'east',
  'west',
] as const
export type StairRailing = (typeof STAIR_RAILINGS)[number]

function isCardinalStairRailing(railing: StairRailing): railing is CardinalDirection {
  return railing === 'north' || railing === 'south' || railing === 'east' || railing === 'west'
}

export const STAIR_RAILING_STYLES = StairRailingStyle.options
export type StairRailingStyleValue = StairRailingStyle

export const STAIR_TO_FLOORS = ['next', 'none'] as const
export type StairToFloor = (typeof STAIR_TO_FLOORS)[number]

export type StairBssObject = {
  in?: string
  north_of?: string
  south_of?: string
  east_of?: string
  west_of?: string
  from?: CrossFloorFromEdge
  above?: string
  align?: CrossFloorAlign
  gap?: number
  layout: StairLayout
  climb: CardinalDirection
  turn?: CardinalDirection
  width: number
  well_width?: number
  steps?: number
  lower_steps?: number
  railing: StairRailing
  railing_style?: StairRailingStyleValue
  to_floor?: StairToFloor
}

export const StairBssInputSchema = z
  .object({
    in: z.string().optional().describe('Place inside an existing room on the target floor.'),
    north_of: z
      .string()
      .optional()
      .describe('Place touching the north side of a room, stair, or light well on the same floor.'),
    south_of: z
      .string()
      .optional()
      .describe('Place touching the south side of a room, stair, or light well on the same floor.'),
    east_of: z
      .string()
      .optional()
      .describe('Place touching the east side of a room, stair, or light well on the same floor.'),
    west_of: z
      .string()
      .optional()
      .describe('Place touching the west side of a room, stair, or light well on the same floor.'),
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
        'Align above a stair, room, or light well on the floor below (inherits layout, climb, turn, width from a stair below).',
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
    layout: z.string().optional().describe('Stair layout: "straight" (default), "l", or "u".'),
    climb: z
      .string()
      .optional()
      .describe(
        'Compass direction the first flight climbs: "north", "south", "east", or "west". Required unless inherited via "above".',
      ),
    turn: z
      .string()
      .optional()
      .describe(
        'Compass direction the second flight turns ("north", "south", "east", or "west", perpendicular to climb). Required for "l" and "u"; forbidden for "straight".',
      ),
    width: z
      .number()
      .optional()
      .describe('Single-flight width in meters (>= 0.6, rounded to 0.05). Defaults to 0.9.'),
    well_width: z
      .number()
      .optional()
      .describe(
        'Inner clear well gap between the two U-stair flights in meters (>= 0, rounded to 0.05). Requires layout: "u". Defaults to 0.',
      ),
    steps: z
      .number()
      .optional()
      .describe(
        'Optional total riser count (>= 2 for straight, >= 4 for L/U). Omit to let Pascal calculate risers automatically from floor height.',
      ),
    lower_steps: z
      .number()
      .optional()
      .describe(
        'Optional riser count for the first flight (L/U only, >= 1 and < steps). Omit to split evenly.',
      ),
    railing: z
      .string()
      .optional()
      .describe('Railing placement: "both" (default), "none", or "inner" / "outer" (L/U only).'),
    railing_style: z
      .string()
      .optional()
      .describe(
        'Railing style: "balusters" (default), "post-and-rail", "cable", "boards", "glass", or "metal".',
      ),
    to_floor: z
      .string()
      .optional()
      .describe(
        '"next" (default, climbs to the floor immediately above) or "none" (unconnected steps).',
      ),
  })
  .passthrough()

const VALID_STAIR_BSS_KEYS = new Set<string>([
  ...CROSS_FLOOR_ANCHOR_KEYS,
  'align',
  'gap',
  'layout',
  'climb',
  'turn',
  'width',
  'well_width',
  'steps',
  'lower_steps',
  'railing',
  'railing_style',
  'to_floor',
])

const CLIMB_TO_ROTATION_DEG: Record<CardinalDirection, number> = {
  south: 0,
  east: 90,
  north: 180,
  west: 270,
}

const TURN_MAP: Record<CardinalDirection, Partial<Record<CardinalDirection, 'left' | 'right'>>> = {
  north: { west: 'left', east: 'right' },
  south: { east: 'left', west: 'right' },
  east: { north: 'left', south: 'right' },
  west: { south: 'left', north: 'right' },
}

export function climbToRotationDeg(climb: CardinalDirection): number {
  return CLIMB_TO_ROTATION_DEG[climb]
}

export function rotationDegToClimb(rotationDeg: number): CardinalDirection {
  const norm = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360
  switch (norm) {
    case 0:
      return 'south'
    case 90:
      return 'east'
    case 180:
      return 'north'
    case 270:
      return 'west'
    default:
      return 'south'
  }
}

export function mapCompassTurnToPascal(
  climb: CardinalDirection,
  turn: CardinalDirection,
): 'left' | 'right' | null {
  return TURN_MAP[climb][turn] ?? null
}

export function pascalTurnToCompass(
  climb: CardinalDirection,
  pascalTurn: 'left' | 'right',
): CardinalDirection {
  const entries = Object.entries(TURN_MAP[climb]) as Array<[CardinalDirection, 'left' | 'right']>
  const match = entries.find(([, side]) => side === pascalTurn)
  return match ? match[0] : 'east'
}

export function mapStairRailingToPascal(
  railing: StairRailing,
  pascalTurn: 'left' | 'right' | undefined,
  climb: CardinalDirection,
): StairRailingMode {
  if (railing === 'both' || railing === 'none') return railing
  if (isCardinalStairRailing(railing)) {
    return mapCompassTurnToPascal(climb, railing) ?? 'both'
  }
  if (railing === 'inner') {
    return pascalTurn === 'right' ? 'right' : 'left'
  }
  return pascalTurn === 'right' ? 'left' : 'right'
}

export function pascalRailingToStairRailing(
  mode: StairRailingMode | undefined,
  layout: StairLayout,
  pascalTurn: 'left' | 'right' | undefined,
  climb: CardinalDirection,
): StairRailing {
  if (!mode || mode === 'both') return 'both'
  if (mode === 'none') return 'none'
  if (layout === 'straight' || !pascalTurn) {
    return pascalTurnToCompass(climb, mode)
  }
  if (mode === 'left') return pascalTurn === 'left' ? 'inner' : 'outer'
  return pascalTurn === 'right' ? 'inner' : 'outer'
}

export type StairBssPreValidation = {
  raw: Record<string, unknown>
  explicitLayout?: StairLayout
  explicitClimb?: CardinalDirection
  explicitTurn?: CardinalDirection
  explicitWidth?: number
  explicitWellWidth?: number
  steps?: number
  lowerSteps?: number
  railing: StairRailing
  railingProvided: boolean
  railingStyle?: StairRailingStyleValue
  toFloor: StairToFloor
  toFloorProvided: boolean
  gap?: number
  align?: CrossFloorAlign
}

function isCardinalDirection(value: string): value is CardinalDirection {
  return (CARDINAL_DIRECTIONS as readonly string[]).includes(value)
}

export function preValidateStairBss(
  rawInput: unknown,
): { ok: true; data: StairBssPreValidation } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        'bss must be a JSON object.',
        'Pass a bss object with climb and a placement anchor (e.g. {"in":"Stair Hall","climb":"north"}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (FORBIDDEN_DIRECTION_RE.test(key)) {
      return { ok: false, error: invalidDirectionError(key) }
    }
    if (!VALID_STAIR_BSS_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid stair bss keys: ${[...VALID_STAIR_BSS_KEYS].join(', ')}.`,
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

  let explicitLayout: StairLayout | undefined
  if (normalized.layout !== undefined) {
    if (typeof normalized.layout !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid stair layout "${String(normalized.layout)}".`,
          'Use "straight", "l", or "u".',
        ),
      }
    }
    const candidate = normalized.layout.trim().toLowerCase()
    if (!(STAIR_LAYOUTS as readonly string[]).includes(candidate)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid stair layout "${normalized.layout}".`,
          'Use "straight", "l", or "u".',
        ),
      }
    }
    explicitLayout = candidate as StairLayout
  }

  let explicitClimb: CardinalDirection | undefined
  if (normalized.climb !== undefined) {
    if (typeof normalized.climb !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid climb "${String(normalized.climb)}".`,
          'Use one of: "north", "south", "east", "west".',
        ),
      }
    }
    const trimmed = normalized.climb.trim()
    if (FORBIDDEN_DIRECTION_RE.test(trimmed)) {
      return { ok: false, error: invalidDirectionError(trimmed) }
    }
    const lower = trimmed.toLowerCase()
    if (!isCardinalDirection(lower)) {
      return {
        ok: false,
        error: toolError(
          'invalid_direction',
          `Invalid climb direction "${normalized.climb}".`,
          'Use only cardinal directions: "north", "south", "east", "west".',
        ),
      }
    }
    explicitClimb = lower
  }

  let explicitTurn: CardinalDirection | undefined
  if (normalized.turn !== undefined) {
    if (typeof normalized.turn !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid turn "${String(normalized.turn)}".`,
          'Use one of: "north", "south", "east", "west".',
        ),
      }
    }
    const trimmed = normalized.turn.trim()
    if (FORBIDDEN_DIRECTION_RE.test(trimmed)) {
      return { ok: false, error: invalidDirectionError(trimmed) }
    }
    const lower = trimmed.toLowerCase()
    if (!isCardinalDirection(lower)) {
      return {
        ok: false,
        error: toolError(
          'invalid_direction',
          `Invalid turn direction "${normalized.turn}".`,
          'Use only cardinal directions: "north", "south", "east", "west".',
        ),
      }
    }
    explicitTurn = lower
  }

  let explicitWidth: number | undefined
  if (normalized.width !== undefined) {
    if (
      typeof normalized.width !== 'number' ||
      !Number.isFinite(normalized.width) ||
      normalized.width < STAIR_MIN_WIDTH_M ||
      normalized.width > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Stair width (${String(normalized.width)} m) must be at least ${formatNumber(STAIR_MIN_WIDTH_M)} m.`,
          `Pass width >= ${formatNumber(STAIR_MIN_WIDTH_M)} m (rounded to 0.05 m).`,
        ),
      }
    }
    explicitWidth = roundToGrid(normalized.width)
  }

  let explicitWellWidth: number | undefined
  if (normalized.well_width !== undefined) {
    if (
      typeof normalized.well_width !== 'number' ||
      !Number.isFinite(normalized.well_width) ||
      normalized.well_width < 0 ||
      normalized.well_width > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Invalid well_width (${String(normalized.well_width)}).`,
          'Pass well_width as a non-negative number in meters (e.g. 0 or 1.6, rounded to 0.05 m).',
        ),
      }
    }
    explicitWellWidth = roundToGrid(normalized.well_width)
  }

  let steps: number | undefined
  if (normalized.steps !== undefined) {
    if (
      typeof normalized.steps !== 'number' ||
      !Number.isInteger(normalized.steps) ||
      normalized.steps < 2
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Invalid steps (${String(normalized.steps)}).`,
          'Pass steps as an integer >= 2 for straight stairs or >= 4 for L/U stairs.',
        ),
      }
    }
    steps = normalized.steps
  }

  let lowerSteps: number | undefined
  if (normalized.lower_steps !== undefined) {
    if (
      typeof normalized.lower_steps !== 'number' ||
      !Number.isInteger(normalized.lower_steps) ||
      normalized.lower_steps < 1
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Invalid lower_steps (${String(normalized.lower_steps)}).`,
          'Pass lower_steps as an integer >= 1 and less than total steps.',
        ),
      }
    }
    lowerSteps = normalized.lower_steps
  }

  let railing: StairRailing = 'both'
  const railingProvided = normalized.railing !== undefined
  if (railingProvided) {
    if (typeof normalized.railing !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid railing "${String(normalized.railing)}".`,
          'Use "both", "none", "inner", or "outer".',
        ),
      }
    }
    const trimmed = normalized.railing.trim()
    if (FORBIDDEN_DIRECTION_RE.test(trimmed)) {
      return { ok: false, error: invalidDirectionError(trimmed) }
    }
    const lower = trimmed.toLowerCase()
    if (!(STAIR_RAILINGS as readonly string[]).includes(lower)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid railing "${normalized.railing}".`,
          'Use "both", "none", a side direction ("north", "south", "east", "west" for straight stairs), or "inner"/"outer" (L/U only).',
        ),
      }
    }
    railing = lower as StairRailing
  }

  let railingStyle: StairRailingStyleValue | undefined
  if (normalized.railing_style !== undefined) {
    if (typeof normalized.railing_style !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid railing_style "${String(normalized.railing_style)}".`,
          `Use one of: ${STAIR_RAILING_STYLES.join(', ')}.`,
        ),
      }
    }
    const lower = normalized.railing_style.trim().toLowerCase()
    const parsed = StairRailingStyle.safeParse(lower)
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown railing_style "${normalized.railing_style}".`,
          `Use one of: ${STAIR_RAILING_STYLES.join(', ')}.`,
        ),
      }
    }
    railingStyle = parsed.data
  }

  let toFloor: StairToFloor = 'next'
  const toFloorProvided = normalized.to_floor !== undefined
  if (toFloorProvided) {
    if (typeof normalized.to_floor !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid to_floor "${String(normalized.to_floor)}".`,
          'Use "next" or "none".',
        ),
      }
    }
    const lower = normalized.to_floor.trim().toLowerCase()
    if (!(STAIR_TO_FLOORS as readonly string[]).includes(lower)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid to_floor "${normalized.to_floor}".`,
          'Use "next" or "none".',
        ),
      }
    }
    toFloor = lower as StairToFloor
  }

  return {
    ok: true,
    data: {
      raw: normalized,
      explicitLayout,
      explicitClimb,
      explicitTurn,
      explicitWidth,
      explicitWellWidth,
      steps,
      lowerSteps,
      railing,
      railingProvided,
      railingStyle,
      toFloor,
      toFloorProvided,
      gap: typeof normalized.gap === 'number' ? normalized.gap : undefined,
      align: normalized.align as CrossFloorAlign | undefined,
    },
  }
}

export function inferStairShapeFromNode(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): {
  layout: StairLayout
  climb: CardinalDirection
  turn?: CardinalDirection
  pascalTurn?: 'left' | 'right'
  width: number
  wellWidth?: number
  steps: number
  lowerSteps?: number
} {
  const segments = (stair.children ?? [])
    .map((id) => nodes[id])
    .filter((n): n is StairSegmentNode => n?.type === 'stair-segment')
  const flights = segments.filter((s) => s.segmentType === 'stair' && !s.winder)
  const landings = segments.filter((s) => s.segmentType === 'landing')

  const climb = rotationDegToClimb(((stair.rotation ?? 0) * 180) / Math.PI)
  const width = roundToGrid(stair.width ?? DEFAULT_STAIR_WIDTH_M)
  const steps = stair.stepCount ?? flights.reduce((sum, f) => sum + f.stepCount, 0)

  let layout: StairLayout = 'straight'
  let pascalTurn: 'left' | 'right' | undefined
  if (flights.length >= 2) {
    const landingAttach = landings.find(
      (l) => l.attachmentSide === 'left' || l.attachmentSide === 'right',
    )?.attachmentSide
    const secondFlightAttach = flights[1]?.attachmentSide
    if (landings.length >= 2 || landingAttach === 'left' || landingAttach === 'right') {
      layout = 'u'
      pascalTurn =
        landingAttach === 'left' || landingAttach === 'right'
          ? landingAttach
          : secondFlightAttach === 'left' || secondFlightAttach === 'right'
            ? secondFlightAttach
            : 'left'
    } else {
      layout = 'l'
      pascalTurn =
        secondFlightAttach === 'left' || secondFlightAttach === 'right'
          ? secondFlightAttach
          : 'left'
    }
  }

  let wellWidth: number | undefined
  if (layout === 'u' && landings.length >= 3) {
    const bridgeLen = roundToGrid(landings[1]!.length)
    if (bridgeLen > 0) {
      wellWidth = bridgeLen
    }
  }

  const turn = pascalTurn ? pascalTurnToCompass(climb, pascalTurn) : undefined
  const lowerSteps = flights.length >= 2 ? flights[0]!.stepCount : undefined
  return { layout, climb, turn, pascalTurn, width, wellWidth, steps, lowerSteps }
}

export type ResolvedStairPlan = {
  bss: StairBssObject
  x: number
  z: number
  rotationDeg: number
  pascalTurn?: 'left' | 'right'
  pascalRailingMode: StairRailingMode
  railingStyle: StairRailingStyleValue
  plannedStepCount: number
  footprintWidth: number
  footprintDepth: number
  defaultsUsed: string[]
}

/**
 * Resolve full stair configuration, validate layout/steps/turn/railing constraints,
 * resolve `above` inheritance, and compute exact `[x, z]` via `planStairPreset` + `stairFootprintAABB`.
 */
export function resolveStairBssAndPlacement(params: {
  pre: StairBssPreValidation
  nodes: Readonly<Record<string, AnyNode>>
  lotBounds: LotBounds
  targetFloor: LevelNode
  nextFloor: LevelNode | null
  orderedFloors: readonly LevelNode[]
  allEntities: readonly NamedProjectEntity[]
}): { ok: true; plan: ResolvedStairPlan } | { ok: false; error: ToolErrorResult } {
  const { pre, nodes, lotBounds, targetFloor, nextFloor, orderedFloors, allEntities } = params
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
    targetFloor,
    orderedFloors,
    allEntities,
  })
  if (!anchorRes.ok) return anchorRes

  const anchor = anchorRes.anchor
  const belowStairNode =
    anchor.kind === 'above' && anchor.belowEntity?.kind === 'stair'
      ? (anchor.belowEntity.node as StairNode)
      : null
  const belowInferred = belowStairNode ? inferStairShapeFromNode(belowStairNode, nodes) : null

  const defaultsUsed: string[] = []

  const layout: StairLayout = pre.explicitLayout ?? belowInferred?.layout ?? 'straight'
  if (pre.explicitLayout === undefined && belowInferred === null) {
    // Straight is default when not inherited, no need to fail
  }

  const climb = pre.explicitClimb ?? belowInferred?.climb
  if (!climb) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        'Missing required "climb" direction in stair bss.',
        'Pass climb as "north", "south", "east", or "west" (or use above: "<stair>" to inherit).',
      ),
    }
  }

  let turn = pre.explicitTurn
  if (layout === 'straight') {
    if (turn !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          '"turn" cannot be used with layout "straight".',
          'Remove "turn" or change layout to "l" or "u".',
        ),
      }
    }
    if (pre.lowerSteps !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          '"lower_steps" cannot be used with layout "straight".',
          'Remove "lower_steps" or change layout to "l" or "u".',
        ),
      }
    }
  } else {
    turn =
      turn ??
      (belowInferred && belowInferred.layout !== 'straight' ? belowInferred.turn : undefined)
    if (!turn) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Missing required "turn" direction for "${layout}" stair.`,
          'Pass turn as a compass direction perpendicular to climb (e.g. climb: "north", turn: "east").',
        ),
      }
    }
  }

  let pascalTurn: 'left' | 'right' | undefined
  if (layout !== 'straight' && turn) {
    const mapped = mapCompassTurnToPascal(climb, turn)
    if (!mapped) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Stair turn "${turn}" is parallel to climb "${climb}".`,
          `Pass a perpendicular turn direction for climb "${climb}".`,
        ),
      }
    }
    pascalTurn = mapped
  }

  if (layout === 'straight' && (pre.railing === 'inner' || pre.railing === 'outer')) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `railing "${pre.railing}" is only valid for "l" or "u" stairs, not "straight".`,
        'Use railing "both", "none", or a perpendicular side ("north", "south", "east", "west") for a straight stair.',
      ),
    }
  }
  if (isCardinalStairRailing(pre.railing)) {
    if (layout !== 'straight') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Cardinal railing "${pre.railing}" is only valid for "straight" stairs, not "${layout}".`,
          'Use railing "both", "none", "inner", or "outer" for L/U stairs.',
        ),
      }
    }
    if (!mapCompassTurnToPascal(climb, pre.railing)) {
      const validSides = Object.keys(TURN_MAP[climb]).join('" or "')
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Railing side "${pre.railing}" is parallel to climb "${climb}".`,
          `For a straight stair climbing ${climb}, use railing "${validSides}", "both", or "none".`,
        ),
      }
    }
  }

  let width: number
  if (pre.explicitWidth !== undefined) {
    width = pre.explicitWidth
  } else if (belowInferred) {
    width = belowInferred.width
  } else {
    width = DEFAULT_STAIR_WIDTH_M
    defaultsUsed.push(`width = ${formatNumber(DEFAULT_STAIR_WIDTH_M)} m`)
  }

  let wellWidth = 0
  if (pre.explicitWellWidth !== undefined) {
    if (layout !== 'u') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"well_width" is only valid for "u" stairs, not "${layout}".`,
          'Set layout: "u" explicitly when using "well_width", or remove "well_width".',
        ),
      }
    }
    wellWidth = pre.explicitWellWidth
  } else if (layout === 'u' && belowInferred?.wellWidth && belowInferred.wellWidth > 0) {
    wellWidth = belowInferred.wellWidth
  }

  const minSteps = layout === 'straight' ? 2 : 4
  if (pre.steps !== undefined && pre.steps < minSteps) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `A ${layout === 'straight' ? 'straight' : layout.toUpperCase()} stair requires at least ${minSteps} steps (got ${pre.steps}).`,
        `Pass steps >= ${minSteps} or omit steps for automatic sizing.`,
      ),
    }
  }
  if (pre.steps !== undefined && pre.lowerSteps !== undefined && pre.lowerSteps >= pre.steps) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `lower_steps (${pre.lowerSteps}) must be less than total steps (${pre.steps}).`,
        `Pass lower_steps between 1 and ${pre.steps - 1}.`,
      ),
    }
  }

  if (!pre.railingProvided) {
    defaultsUsed.push('railing = both')
  }
  if (!pre.toFloorProvided) {
    defaultsUsed.push(
      nextFloor
        ? `to_floor = next (${targetFloor.level + 1 === nextFloor.level && nextFloor.metadata?.aiArchitectRole !== 'roof' ? `floor ${nextFloor.level}` : nextFloor.metadata?.aiArchitectRole === 'roof' ? 'roof floor' : `floor ${nextFloor.level}`})`
        : 'to_floor = none',
    )
  }

  const rotationDeg = climbToRotationDeg(climb)
  const rotationRad = (rotationDeg * Math.PI) / 180
  const pascalRailingMode = mapStairRailingToPascal(pre.railing, pascalTurn, climb)
  const railingStyle = pre.railingStyle ?? 'balusters'

  const computePlanAt = (posX: number, posZ: number) => {
    const draft = StairNode.parse({
      parentId: targetFloor.id,
      position: [posX, 0, posZ],
      rotation: rotationRad,
      stairType: 'straight',
      uniformRisers: true,
      fromLevelId: targetFloor.id,
      toLevelId: nextFloor?.id ?? null,
      width,
      railingMode: pascalRailingMode,
      railingStyle,
      children: [],
    })
    const targetLevelNode = nodes[targetFloor.id] as LevelNode | undefined
    const scratchNodes: Record<string, AnyNode> = {
      ...(nodes as Record<string, AnyNode>),
      ...(targetLevelNode
        ? {
            [targetFloor.id]: {
              ...targetLevelNode,
              children: [...targetLevelNode.children, draft.id],
            } as AnyNode,
          }
        : {}),
      [draft.id]: draft,
    }
    const plan = planStairPreset(draft, scratchNodes, {
      layout,
      turn: pascalTurn,
      width,
      stepCount: pre.steps,
      lowerStepCount: pre.lowerSteps,
    })
    let segmentsForBox = plan.segments
    let stairForBox = plan.stair
    if (layout === 'u' && wellWidth > 0 && pascalTurn && plan.segments.length === 4) {
      const [f1, l1, l2, f2] = plan.segments
      const bridge = StairSegmentNode.parse({
        parentId: plan.stair.id,
        segmentType: 'landing',
        visible: true,
        position: [0, 0, 0],
        rotation: 0,
        attachmentSide: pascalTurn,
        width,
        length: wellWidth,
        height: 0,
        stepCount: 0,
        fillToFloor: l1!.fillToFloor ?? plan.stair.fillToFloor,
        thickness: l1!.thickness ?? plan.stair.thickness,
      })
      const updatedL2 = { ...l2!, attachmentSide: 'front' as const }
      segmentsForBox = [f1!, l1!, bridge, updatedL2, f2!]
      stairForBox = {
        ...plan.stair,
        children: segmentsForBox.map((s) => s.id),
      }
    }
    const proposed: Record<string, AnyNode> = {
      ...scratchNodes,
      [stairForBox.id]: stairForBox,
    }
    for (const seg of segmentsForBox) proposed[seg.id] = seg
    const localWorldBox = stairFootprintAABB(
      { ...stairForBox, position: [0, 0, 0], rotation: rotationRad },
      proposed,
    )
    return { plan, localWorldBox }
  }

  let pass1: ReturnType<typeof computePlanAt>
  try {
    pass1 = computePlanAt(0, 0)
  } catch (err) {
    const msg = err instanceof RangeError ? err.message : 'Invalid stair sizing.'
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        msg,
        `Check steps (>= ${minSteps}) and lower_steps (>= 1 and < steps).`,
      ),
    }
  }

  if (!pass1.localWorldBox) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        'Could not compute stair footprint.',
        'Check stair parameters.',
      ),
    }
  }

  const boxW1 = roundToGrid(pass1.localWorldBox.maxX - pass1.localWorldBox.minX)
  const boxD1 = roundToGrid(pass1.localWorldBox.maxZ - pass1.localWorldBox.minZ)

  const rect1Res = resolveCrossFloorRect({
    anchor,
    width: boxW1,
    depth: boxD1,
    fromEdge: pre.raw.from as CrossFloorFromEdge | undefined,
    align: pre.align,
    gap: pre.gap ?? 0,
    lotBounds,
  })
  if (!rect1Res.ok) return rect1Res

  const approxX = rect1Res.rect.minX - pass1.localWorldBox.minX
  const approxZ = rect1Res.rect.minZ - pass1.localWorldBox.minZ

  // Pass 2 at target position so destination slab elevation is reflected in auto step count
  let pass2: ReturnType<typeof computePlanAt>
  try {
    pass2 = computePlanAt(approxX, approxZ)
  } catch (err) {
    const msg = err instanceof RangeError ? err.message : 'Invalid stair sizing.'
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        msg,
        `Check steps (>= ${minSteps}) and lower_steps (>= 1 and < steps).`,
      ),
    }
  }

  const finalBox = pass2.localWorldBox ?? pass1.localWorldBox
  const boxW = roundToGrid(finalBox.maxX - finalBox.minX)
  const boxD = roundToGrid(finalBox.maxZ - finalBox.minZ)

  const rect2Res = resolveCrossFloorRect({
    anchor,
    width: boxW,
    depth: boxD,
    fromEdge: pre.raw.from as CrossFloorFromEdge | undefined,
    align: pre.align,
    gap: pre.gap ?? 0,
    lotBounds,
  })
  if (!rect2Res.ok) return rect2Res

  const finalX = Number((rect2Res.rect.minX - finalBox.minX).toFixed(6))
  const finalZ = Number((rect2Res.rect.minZ - finalBox.minZ).toFixed(6))

  if (pre.align === undefined && rect2Res.appliedAlign !== undefined) {
    defaultsUsed.push(`align = ${rect2Res.appliedAlign}`)
  }

  const normalizedBss: StairBssObject = {
    ...(anchor.kind === 'in' ? { in: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'north_of' ? { north_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'south_of' ? { south_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'east_of' ? { east_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'west_of' ? { west_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'from' ? { from: pre.raw.from as CrossFloorFromEdge } : {}),
    ...(anchor.kind === 'above' ? { above: anchor.belowEntity!.name } : {}),
    ...(rect2Res.appliedAlign !== undefined ? { align: rect2Res.appliedAlign } : {}),
    ...(pre.gap !== undefined && pre.gap > 0 ? { gap: pre.gap } : {}),
    layout,
    climb,
    ...(turn !== undefined ? { turn } : {}),
    width,
    ...(wellWidth > 0 ? { well_width: wellWidth } : {}),
    ...(pre.steps !== undefined ? { steps: pre.steps } : {}),
    ...(pre.lowerSteps !== undefined ? { lower_steps: pre.lowerSteps } : {}),
    railing: pre.railing,
    ...(pre.railingStyle !== undefined ? { railing_style: pre.railingStyle } : {}),
    ...(pre.toFloorProvided ? { to_floor: pre.toFloor } : {}),
  }

  return {
    ok: true,
    plan: {
      bss: normalizedBss,
      x: finalX,
      z: finalZ,
      rotationDeg,
      pascalTurn,
      pascalRailingMode,
      railingStyle,
      plannedStepCount: pass2.plan.stair.stepCount,
      footprintWidth: Number((finalBox.maxX - finalBox.minX).toFixed(2)),
      footprintDepth: Number((finalBox.maxZ - finalBox.minZ).toFixed(2)),
      defaultsUsed,
    },
  }
}

export function formatStairLayoutLabel(layout: StairLayout): string {
  if (layout === 'l') return 'L-shape'
  if (layout === 'u') return 'U-shape'
  return 'straight'
}

export function reconcileStairBss(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): StairBssObject {
  const inferred = inferStairShapeFromNode(stair, nodes)
  const rawBss = stair.metadata?.bss
  const pre = isPlainObject(rawBss) ? preValidateStairBss(rawBss) : null

  const base = pre?.ok ? pre.data : null
  const railing = pascalRailingToStairRailing(
    stair.railingMode,
    inferred.layout,
    inferred.pascalTurn,
    inferred.climb,
  )
  const anchorFields: Partial<StairBssObject> = {}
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

  // Keep steps / lower_steps only if explicitly stored in metadata.bss
  const explicitSteps = base?.steps !== undefined ? inferred.steps : undefined
  const explicitLowerSteps =
    base?.lowerSteps !== undefined && inferred.layout !== 'straight'
      ? inferred.lowerSteps
      : undefined

  return {
    ...anchorFields,
    layout: inferred.layout,
    climb: inferred.climb,
    ...(inferred.turn !== undefined ? { turn: inferred.turn } : {}),
    width: inferred.width,
    ...(inferred.layout === 'u' && inferred.wellWidth && inferred.wellWidth > 0
      ? { well_width: inferred.wellWidth }
      : {}),
    ...(explicitSteps !== undefined ? { steps: explicitSteps } : {}),
    ...(explicitLowerSteps !== undefined ? { lower_steps: explicitLowerSteps } : {}),
    railing,
    ...(stair.railingStyle && stair.railingStyle !== 'balusters'
      ? { railing_style: stair.railingStyle }
      : base?.railingStyle !== undefined
        ? { railing_style: base.railingStyle }
        : {}),
    ...(stair.toLevelId === null
      ? { to_floor: 'none' }
      : base?.toFloorProvided
        ? { to_floor: base.toFloor }
        : {}),
  }
}

export function computeStairSegmentsSummary(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): {
  aabb: Rect2D | null
  width: number
  depth: number
  steps: number
  layout: StairLayout
  climb: CardinalDirection
  turn?: CardinalDirection
  wellWidth?: number
} {
  const aabb = stairFootprintAABB(stair, nodes)
  const inferred = inferStairShapeFromNode(stair, nodes)
  return {
    aabb: aabb ? { minX: aabb.minX, maxX: aabb.maxX, minZ: aabb.minZ, maxZ: aabb.maxZ } : null,
    width: aabb ? Number((aabb.maxX - aabb.minX).toFixed(2)) : inferred.width,
    depth: aabb ? Number((aabb.maxZ - aabb.minZ).toFixed(2)) : 0,
    steps: inferred.steps,
    layout: inferred.layout,
    climb: inferred.climb,
    turn: inferred.turn,
    wellWidth: inferred.wellWidth,
  }
}

export function vectorToCardinal(dx: number, dz: number): CardinalDirection {
  if (Math.abs(dx) >= Math.abs(dz)) {
    return dx >= 0 ? 'east' : 'west'
  }
  return dz >= 0 ? 'south' : 'north'
}

export function cardinalToArrow(dir: CardinalDirection): '^' | 'v' | '>' | '<' {
  switch (dir) {
    case 'north':
      return '^'
    case 'south':
      return 'v'
    case 'east':
      return '>'
    case 'west':
      return '<'
  }
}

export function cardinalOpposite(dir: CardinalDirection): CardinalDirection {
  switch (dir) {
    case 'north':
      return 'south'
    case 'south':
      return 'north'
    case 'east':
      return 'west'
    case 'west':
      return 'east'
  }
}

export type StairAccessPoint = {
  point: [number, number]
  outwardVector: [number, number]
  facing: CardinalDirection
}

export type StairEntryExitInfo = {
  entry: StairAccessPoint
  exit: StairAccessPoint
}

function normalizeVec2(dx: number, dz: number): [number, number] {
  const len = Math.hypot(dx, dz)
  if (len <= 1e-8) return [0, 0]
  return [dx / len, dz / len]
}

/**
 * Compute world-plan entry (foot) and exit (head) points and outward facing vectors
 * from Pascal's `resolveStairWalkingPaths`.
 */
export function resolveStairEntryExit(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): StairEntryExitInfo | null {
  const segments = (stair.children ?? [])
    .map((id) => nodes[id])
    .filter((n): n is StairSegmentNode => n?.type === 'stair-segment')
  if (segments.length === 0 && (stair.stairType ?? 'straight') === 'straight') return null

  const totalRise = resolveStairTotalRise(stair, nodes as Record<string, AnyNode>)
  const paths = resolveStairWalkingPaths(stair, segments, totalRise)
  const flat = paths.flat()
  if (flat.length < 2) return null

  const toWorld = (lx: number, lz: number): [number, number] => {
    const [rx, rz] = rotateXZ(lx, lz, stair.rotation ?? 0)
    return [stair.position[0] + rx, stair.position[2] + rz]
  }

  const p0 = flat[0]!
  const p1 = flat[1]!
  const w0 = toWorld(p0[0], p0[2])
  const w1 = toWorld(p1[0], p1[2])
  const entryVec = normalizeVec2(w0[0] - w1[0], w0[1] - w1[1])

  const pPrev = flat[flat.length - 2]!
  const pLast = flat[flat.length - 1]!
  const wPrev = toWorld(pPrev[0], pPrev[2])
  const wLast = toWorld(pLast[0], pLast[2])
  const exitVec = normalizeVec2(wLast[0] - wPrev[0], wLast[1] - wPrev[1])

  if ((entryVec[0] === 0 && entryVec[1] === 0) || (exitVec[0] === 0 && exitVec[1] === 0)) {
    return null
  }

  return {
    entry: {
      point: w0,
      outwardVector: entryVec,
      facing: vectorToCardinal(entryVec[0], entryVec[1]),
    },
    exit: {
      point: wLast,
      outwardVector: exitVec,
      facing: vectorToCardinal(exitVec[0], exitVec[1]),
    },
  }
}
