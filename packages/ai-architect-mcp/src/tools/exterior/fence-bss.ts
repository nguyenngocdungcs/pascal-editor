import type { AnyNode, FenceGateNode, FenceNode, LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, roundToGrid } from '../../helpers/units'
import { FORBIDDEN_DIRECTION_RE, invalidDirectionError } from '../cross-floor/placement'
import { getFloorLabel, isAiArchitectRoofFloor } from '../floors/helpers'
import { roomEdgeSpan } from '../openings/bss'
import { isPlainObject, type LotBounds } from '../rooms/bss'
import { getAllProjectRooms } from '../rooms/helpers'
import type { FenceEntry } from './helpers'

export const FENCE_NODE_STYLES = [
  'privacy',
  'slat',
  'horizontal',
  'guard',
  'rail',
  'picket',
] as const
export type FenceNodeStyle = (typeof FENCE_NODE_STYLES)[number]

export const RAILING_FENCE_STYLES = ['glass', 'metal'] as const
export type RailingFenceStyle = (typeof RAILING_FENCE_STYLES)[number]

export const WALL_FENCE_STYLES = ['wall'] as const
export type WallFenceStyle = (typeof WALL_FENCE_STYLES)[number]

export const ALL_FENCE_STYLES = [
  ...FENCE_NODE_STYLES,
  ...RAILING_FENCE_STYLES,
  ...WALL_FENCE_STYLES,
] as const
export type AiFenceStyle = (typeof ALL_FENCE_STYLES)[number]

export const FENCE_BASES = ['grounded', 'floating', 'raised'] as const
export type AiFenceBase = (typeof FENCE_BASES)[number]

export const FENCE_ALIGNS = ['center', 'north', 'south', 'east', 'west'] as const
export type FenceAlign = (typeof FENCE_ALIGNS)[number]

export const GATE_LEAVES = ['single', 'double'] as const
export type GateLeaf = (typeof GATE_LEAVES)[number]

export const FENCE_MIN_LENGTH_M = 0.3
export const FENCE_MIN_HEIGHT_M = 0.6
export const FENCE_MAX_HEIGHT_M = 3.5
export const GATE_MIN_WIDTH_M = 0.35
export const GATE_POST_CLEARANCE_M = 0.2

export function isRailingFenceStyle(style: AiFenceStyle): style is RailingFenceStyle {
  return style === 'glass' || style === 'metal'
}

export function isWallFenceStyle(style: AiFenceStyle): style is WallFenceStyle {
  return style === 'wall'
}

export function isWallBackedFenceStyle(style: AiFenceStyle): boolean {
  return isRailingFenceStyle(style) || isWallFenceStyle(style)
}

export function defaultFenceStyleForFloor(floor: LevelNode): AiFenceStyle {
  return floor.level === 0 && !isAiArchitectRoofFloor(floor) ? 'slat' : 'glass'
}

export function defaultFenceHeightForFloor(floor: LevelNode): number {
  return floor.level === 0 && !isAiArchitectRoofFloor(floor) ? 1.8 : 1.1
}

export type FenceGateBss = {
  width: number
  leaf: GateLeaf
  align: FenceAlign
  offset?: number
}

export type FencePointBss = {
  x: number
  z: number
}

export type FenceBssObject = {
  on?: string
  from_point?: FencePointBss
  to_point?: FencePointBss
  length?: number
  align?: FenceAlign
  offset?: number
  height?: number
  gate?: FenceGateBss
}

export const FenceBssInputSchema = z
  .object({
    on: z
      .string()
      .optional()
      .describe(
        'Place along a room edge ("<room> / <side>") or lot edge ("lot <side> edge") using north, south, east, or west.',
      ),
    from_point: z
      .object({ x: z.number(), z: z.number() })
      .optional()
      .describe(
        'Start point in meters from the south-west lot corner (use together with to_point).',
      ),
    to_point: z
      .object({ x: z.number(), z: z.number() })
      .optional()
      .describe(
        'End point in meters from the south-west lot corner (use together with from_point).',
      ),
    length: z
      .number()
      .optional()
      .describe(
        'Segment length along "on" in meters (>= 0.3, rounded to 0.05). Omit for full edge.',
      ),
    align: z
      .string()
      .optional()
      .describe(
        'Alignment along "on" edge: "center" (default), "west", "east", "north", or "south".',
      ),
    offset: z
      .number()
      .optional()
      .describe('Offset along "on" edge in meters (rounded to 0.05). Defaults to 0.'),
    height: z
      .number()
      .optional()
      .describe(
        'Fence/railing height in meters (0.6..3.5). Defaults to 1.8 (floor 0) or 1.1 (upper/roof).',
      ),
    gate: z
      .object({
        width: z.number().optional(),
        leaf: z.enum(GATE_LEAVES).optional(),
        align: z.string().optional(),
        offset: z.number().optional(),
      })
      .passthrough()
      .optional()
      .describe('Optional gate configuration on FenceNode styles (rejected for glass/metal).'),
  })
  .passthrough()

const VALID_FENCE_BSS_KEYS = new Set<string>([
  'on',
  'from_point',
  'to_point',
  'length',
  'align',
  'offset',
  'height',
  'gate',
])

const VALID_GATE_KEYS = new Set<string>(['width', 'leaf', 'align', 'offset'])
const TOP_LEVEL_DISALLOWED_IN_FENCE_BSS = new Set<string>(['style', 'base', 'material'])

export type ParsedFenceOn =
  | { kind: 'lot'; side: 'north' | 'south' | 'east' | 'west' }
  | { kind: 'room'; room: string; side: 'north' | 'south' | 'east' | 'west' }

export function parseFenceOnString(
  rawOn: string,
): { ok: true; value: ParsedFenceOn } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawOn.trim()
  if (!trimmed) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'Invalid "on" value "".',
        'Use "<room> / <side>" (e.g. "Balcony 1 / south") or "lot <side> edge" (e.g. "lot south edge").',
      ),
    }
  }

  const lotMatch = /^lot\s+([a-z-]+)\s+edge$/i.exec(trimmed)
  if (lotMatch) {
    const side = lotMatch[1]!.toLowerCase()
    if (FORBIDDEN_DIRECTION_RE.test(side)) {
      return { ok: false, error: invalidDirectionError(side) }
    }
    if (side === 'north' || side === 'south' || side === 'east' || side === 'west') {
      return { ok: true, value: { kind: 'lot', side } }
    }
    return {
      ok: false,
      error: toolError(
        'invalid_direction',
        `Invalid lot edge direction "${lotMatch[1]}" in "on".`,
        'Use only cardinal directions: "lot north edge", "lot south edge", "lot east edge", or "lot west edge".',
      ),
    }
  }

  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    const room = trimmed.slice(0, slashIdx).trim()
    const rawSide = trimmed
      .slice(slashIdx + 1)
      .trim()
      .toLowerCase()
    if (FORBIDDEN_DIRECTION_RE.test(rawSide)) {
      return { ok: false, error: invalidDirectionError(rawSide) }
    }
    if (rawSide === 'north' || rawSide === 'south' || rawSide === 'east' || rawSide === 'west') {
      return { ok: true, value: { kind: 'room', room, side: rawSide } }
    }
    return {
      ok: false,
      error: toolError(
        'invalid_direction',
        `Invalid side "${rawSide}" in "on".`,
        'Use only cardinal directions: north, south, east, west (e.g. "Balcony 1 / south").',
      ),
    }
  }

  if (FORBIDDEN_DIRECTION_RE.test(trimmed)) {
    return { ok: false, error: invalidDirectionError(trimmed) }
  }

  return {
    ok: false,
    error: toolError(
      'invalid_placement',
      `Invalid "on" target "${rawOn}".`,
      'Use "<room> / <side>" (e.g. "Balcony 1 / south") or "lot <side> edge" (e.g. "lot south edge").',
    ),
  }
}

function parsePointObj(
  raw: unknown,
  fieldName: string,
): { ok: true; point: FencePointBss } | { ok: false; error: ToolErrorResult } {
  if (
    !isPlainObject(raw) ||
    typeof raw.x !== 'number' ||
    typeof raw.z !== 'number' ||
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.z)
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Invalid "${fieldName}" coordinates.`,
        `Pass ${fieldName} as { x: number, z: number } in meters from the south-west lot corner.`,
      ),
    }
  }
  return {
    ok: true,
    point: { x: roundToGrid(raw.x), z: roundToGrid(raw.z) },
  }
}

export type ValidatedFenceBss = {
  bss: FenceBssObject
  parsedOn?: ParsedFenceOn
  defaultsUsed: string[]
}

export function validateAndNormalizeFenceBss(
  rawInput: unknown,
  style: AiFenceStyle,
  targetFloor: LevelNode,
  options: { allowStripGate?: boolean } = {},
): { ok: true; value: ValidatedFenceBss } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss must be a JSON object.',
        'Pass a bss object with "on" (or "from_point" and "to_point").',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (TOP_LEVEL_DISALLOWED_IN_FENCE_BSS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"${key}" does not belong inside bss.`,
          key === 'material'
            ? 'Remove "material" from bss and call set_material after creating the fence.'
            : `Pass "${key}" as a top-level parameter of create_fence / update_fence instead of inside bss.`,
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(key)) {
      return { ok: false, error: invalidDirectionError(key) }
    }
    if (!VALID_FENCE_BSS_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid fence bss keys: ${[...VALID_FENCE_BSS_KEYS].join(', ')}.`,
        ),
      }
    }
  }

  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawInput)) {
    if (value !== undefined) normalized[key] = value
  }

  const hasOn = normalized.on !== undefined
  const hasFromPt = normalized.from_point !== undefined
  const hasToPt = normalized.to_point !== undefined

  if (hasOn && (hasFromPt || hasToPt)) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'Cannot combine "on" with "from_point" / "to_point".',
        'Provide either "on" OR both "from_point" and "to_point".',
      ),
    }
  }
  if (!hasOn && !hasFromPt && !hasToPt) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'Fence bss is missing a location anchor.',
        'Include "on" (e.g. "lot south edge" or "Balcony 1 / south") or "from_point" + "to_point".',
      ),
    }
  }
  if ((hasFromPt && !hasToPt) || (!hasFromPt && hasToPt)) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        '"from_point" and "to_point" must be provided together.',
        'Pass both from_point and to_point as { x, z } coordinates.',
      ),
    }
  }

  let parsedOn: ParsedFenceOn | undefined
  let fromPoint: FencePointBss | undefined
  let toPoint: FencePointBss | undefined

  if (hasOn) {
    if (typeof normalized.on !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"on" must be a string.',
          'Use "<room> / <side>" or "lot <side> edge".',
        ),
      }
    }
    const parsed = parseFenceOnString(normalized.on)
    if (!parsed.ok) return parsed
    parsedOn = parsed.value
  } else {
    const fp = parsePointObj(normalized.from_point, 'from_point')
    if (!fp.ok) return fp
    const tp = parsePointObj(normalized.to_point, 'to_point')
    if (!tp.ok) return tp
    fromPoint = fp.point
    toPoint = tp.point

    for (const edgeKey of ['length', 'align', 'offset'] as const) {
      if (normalized[edgeKey] !== undefined) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${edgeKey}" can only be used with "on", not with "from_point" / "to_point".`,
            `Remove "${edgeKey}" when specifying explicit endpoints.`,
          ),
        }
      }
    }
  }

  let length: number | undefined
  if (normalized.length !== undefined) {
    if (
      typeof normalized.length !== 'number' ||
      !Number.isFinite(normalized.length) ||
      normalized.length < FENCE_MIN_LENGTH_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Fence length (${String(normalized.length)} m) is too short.`,
          `Pass length >= ${formatNumber(FENCE_MIN_LENGTH_M)} m (or omit length to span the full edge).`,
        ),
      }
    }
    length = roundToGrid(normalized.length)
  }

  let align: FenceAlign | undefined
  if (normalized.align !== undefined) {
    if (typeof normalized.align !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${String(normalized.align)}".`,
          'Use one of: "center", "west", "east", "north", "south".',
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(normalized.align)) {
      return { ok: false, error: invalidDirectionError(normalized.align) }
    }
    const lowerAlign = normalized.align.trim().toLowerCase()
    if (!FENCE_ALIGNS.includes(lowerAlign as FenceAlign)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${normalized.align}".`,
          'Use one of: "center", "west", "east", "north", "south".',
        ),
      }
    }
    if (parsedOn) {
      const isHoriz = parsedOn.side === 'north' || parsedOn.side === 'south'
      if (isHoriz && lowerAlign !== 'center' && lowerAlign !== 'west' && lowerAlign !== 'east') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `align "${lowerAlign}" does not match the east-west "${parsedOn.side}" edge.`,
            'Use align "center", "west", or "east" along a north or south edge.',
          ),
        }
      }
      if (!isHoriz && lowerAlign !== 'center' && lowerAlign !== 'north' && lowerAlign !== 'south') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `align "${lowerAlign}" does not match the north-south "${parsedOn.side}" edge.`,
            'Use align "center", "north", or "south" along an east or west edge.',
          ),
        }
      }
    }
    align = lowerAlign as FenceAlign
  }

  let offset: number | undefined
  if (normalized.offset !== undefined) {
    if (typeof normalized.offset !== 'number' || !Number.isFinite(normalized.offset)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid offset (${String(normalized.offset)}).`,
          'Pass offset as a finite number in meters.',
        ),
      }
    }
    const effAlign = align ?? 'center'
    if (effAlign !== 'center' && normalized.offset < 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `offset (${normalized.offset} m) cannot be negative when align is "${effAlign}".`,
          'Pass offset >= 0 with edge alignment, or use align: "center".',
        ),
      }
    }
    offset = roundToGrid(normalized.offset)
  }

  const defaultsUsed: string[] = []
  let height: number
  if (normalized.height !== undefined) {
    if (
      typeof normalized.height !== 'number' ||
      !Number.isFinite(normalized.height) ||
      normalized.height < FENCE_MIN_HEIGHT_M ||
      normalized.height > FENCE_MAX_HEIGHT_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Fence height (${String(normalized.height)} m) is out of range.`,
          `Pass height between ${formatNumber(FENCE_MIN_HEIGHT_M)} and ${formatNumber(FENCE_MAX_HEIGHT_M)} m.`,
        ),
      }
    }
    height = roundToGrid(normalized.height)
  } else {
    height = defaultFenceHeightForFloor(targetFloor)
    defaultsUsed.push(`height = ${formatNumber(height)} m`)
  }

  let gate: FenceGateBss | undefined
  if (normalized.gate !== undefined) {
    if (isWallBackedFenceStyle(style)) {
      if (!options.allowStripGate) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `gate is not supported with style "${style}".`,
            'Remove gate from bss, or choose a fence style (privacy, slat, horizontal, guard, rail, picket).',
          ),
        }
      }
    } else {
      const rawGate = normalized.gate
      if (!isPlainObject(rawGate)) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            'gate must be a JSON object.',
            'Pass gate as { width?: number, leaf?: "single" | "double", align?: string, offset?: number }.',
          ),
        }
      }
      for (const gKey of Object.keys(rawGate)) {
        if (FORBIDDEN_DIRECTION_RE.test(gKey)) {
          return { ok: false, error: invalidDirectionError(gKey) }
        }
        if (!VALID_GATE_KEYS.has(gKey)) {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Unknown gate key "${gKey}".`,
              'Use only valid gate keys: width, leaf, align, offset.',
            ),
          }
        }
      }

      const rawLeaf = rawGate.leaf ?? 'single'
      if (rawLeaf !== 'single' && rawLeaf !== 'double') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid gate leaf "${String(rawGate.leaf)}".`,
            'Use leaf: "single" or "double".',
          ),
        }
      }
      const leaf: GateLeaf = rawLeaf

      let gateWidth: number
      if (rawGate.width !== undefined) {
        if (
          typeof rawGate.width !== 'number' ||
          !Number.isFinite(rawGate.width) ||
          rawGate.width < GATE_MIN_WIDTH_M
        ) {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Gate width (${String(rawGate.width)} m) is too small.`,
              `Pass gate.width >= ${formatNumber(GATE_MIN_WIDTH_M)} m.`,
            ),
          }
        }
        gateWidth = roundToGrid(rawGate.width)
      } else {
        gateWidth = leaf === 'double' ? 3.0 : 1.2
      }

      let gateAlign: FenceAlign = 'center'
      if (rawGate.align !== undefined) {
        if (typeof rawGate.align !== 'string') {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Invalid gate align "${String(rawGate.align)}".`,
              'Use one of: "center", "west", "east", "north", "south".',
            ),
          }
        }
        if (FORBIDDEN_DIRECTION_RE.test(rawGate.align)) {
          return { ok: false, error: invalidDirectionError(rawGate.align) }
        }
        const lowerGateAlign = rawGate.align.trim().toLowerCase()
        if (!FENCE_ALIGNS.includes(lowerGateAlign as FenceAlign)) {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Invalid gate align "${rawGate.align}".`,
              'Use one of: "center", "west", "east", "north", "south".',
            ),
          }
        }
        gateAlign = lowerGateAlign as FenceAlign
      }

      let gateOffset: number | undefined
      if (rawGate.offset !== undefined) {
        if (typeof rawGate.offset !== 'number' || !Number.isFinite(rawGate.offset)) {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Invalid gate offset (${String(rawGate.offset)}).`,
              'Pass gate.offset as a finite number in meters.',
            ),
          }
        }
        if (gateAlign !== 'center' && rawGate.offset < 0) {
          return {
            ok: false,
            error: toolError(
              'invalid_placement',
              `gate.offset (${rawGate.offset} m) cannot be negative when gate.align is "${gateAlign}".`,
              'Pass gate.offset >= 0 with edge alignment, or use align: "center".',
            ),
          }
        }
        const r = roundToGrid(rawGate.offset)
        if (r !== 0) gateOffset = r
      }

      gate = {
        width: gateWidth,
        leaf,
        align: gateAlign,
        ...(gateOffset !== undefined ? { offset: gateOffset } : {}),
      }
    }
  }

  const bss: FenceBssObject = {
    ...(parsedOn
      ? {
          on:
            parsedOn.kind === 'lot'
              ? `lot ${parsedOn.side} edge`
              : `${parsedOn.room} / ${parsedOn.side}`,
        }
      : { from_point: fromPoint, to_point: toPoint }),
    ...(length !== undefined ? { length } : {}),
    ...(align !== undefined ? { align } : {}),
    ...(offset !== undefined && offset !== 0 ? { offset } : {}),
    height,
    ...(gate ? { gate } : {}),
  }

  return {
    ok: true,
    value: { bss, parsedOn, defaultsUsed },
  }
}

export type ResolvedFencePlacement = {
  start: [number, number]
  end: [number, number]
  length: number
  height: number
  bss: FenceBssObject
  locationSummary: string
  gatePlan?: {
    center: number
    width: number
    leafType: GateLeaf
  }
}

export function resolveFencePlacement(params: {
  validated: ValidatedFenceBss
  operations: SceneOperations
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}): { ok: true; value: ResolvedFencePlacement } | { ok: false; error: ToolErrorResult } {
  const { validated, operations, targetFloor, orderedFloors, lotBounds } = params
  const bss: FenceBssObject = { ...validated.bss }

  let start: [number, number]
  let end: [number, number]
  let locationSummary: string

  if (validated.parsedOn) {
    let axis: 'H' | 'V'
    let coord: number
    let edgeMin: number
    let edgeMax: number

    if (validated.parsedOn.kind === 'lot') {
      const side = validated.parsedOn.side
      locationSummary = `on lot ${side} edge`
      if (side === 'north' || side === 'south') {
        axis = 'H'
        coord = side === 'north' ? lotBounds.minZ : lotBounds.maxZ
        edgeMin = lotBounds.minX
        edgeMax = lotBounds.maxX
      } else {
        axis = 'V'
        coord = side === 'west' ? lotBounds.minX : lotBounds.maxX
        edgeMin = lotBounds.minZ
        edgeMax = lotBounds.maxZ
      }
    } else {
      const allRooms = getAllProjectRooms(operations)
      const sameFloorRooms = allRooms.filter((r) => r.parentId === targetFloor.id)
      const key = normalizeName(validated.parsedOn.room)
      const room = sameFloorRooms.find((r) => normalizeName(r.name) === key)
      if (!room) {
        const elsewhere = allRooms.find((r) => normalizeName(r.name) === key)
        if (elsewhere) {
          const otherFloor = orderedFloors.find((f) => f.id === elsewhere.parentId)
          return {
            ok: false,
            error: toolError(
              'invalid_placement',
              `Room "${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
              `Place the fence on ${otherFloor ? getFloorLabel(otherFloor) : 'that floor'} or reference a room on ${getFloorLabel(targetFloor)}.`,
            ),
          }
        }
        const names = sameFloorRooms.map((r) => r.name)
        const closest = findClosestNames(validated.parsedOn.room, names)
        const fix =
          closest.length > 0
            ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
            : names.length > 0
              ? `Available rooms on ${getFloorLabel(targetFloor)}: ${names.map((n) => `"${n}"`).join(', ')}.`
              : `No rooms exist on ${getFloorLabel(targetFloor)} yet.`
        return {
          ok: false,
          error: toolError(
            'unknown_name',
            `No room has the name "${validated.parsedOn.room}".`,
            fix,
          ),
        }
      }
      bss.on = `${room.name} / ${validated.parsedOn.side}`
      locationSummary = `on ${bss.on}`
      const edge = roomEdgeSpan(room, validated.parsedOn.side)
      axis = edge.axis
      coord = edge.coord
      edgeMin = edge.min
      edgeMax = edge.max
    }

    const fullSpan = roundToGrid(edgeMax - edgeMin)
    const targetLength = bss.length ?? fullSpan
    if (targetLength < FENCE_MIN_LENGTH_M) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Edge length (${formatNumber(targetLength)} m) is shorter than minimum ${formatNumber(FENCE_MIN_LENGTH_M)} m.`,
          'Choose a longer edge or specify valid endpoints.',
        ),
      }
    }

    const align = bss.align ?? 'center'
    const offset = bss.offset ?? 0
    let segMin: number
    let segMax: number

    if (align === 'center') {
      const center = (edgeMin + edgeMax) / 2 + offset
      segMin = roundToGrid(center - targetLength / 2)
      segMax = roundToGrid(segMin + targetLength)
    } else if (align === 'west' || align === 'north') {
      segMin = roundToGrid(edgeMin + offset)
      segMax = roundToGrid(segMin + targetLength)
    } else {
      segMax = roundToGrid(edgeMax - offset)
      segMin = roundToGrid(segMax - targetLength)
    }

    start = axis === 'H' ? [segMin, coord] : [coord, segMin]
    end = axis === 'H' ? [segMax, coord] : [coord, segMax]
  } else {
    const fp = bss.from_point!
    const tp = bss.to_point!
    start = [roundToGrid(lotBounds.minX + fp.x), roundToGrid(lotBounds.maxZ - fp.z)]
    end = [roundToGrid(lotBounds.minX + tp.x), roundToGrid(lotBounds.maxZ - tp.z)]
    locationSummary = `from (${formatNumber(fp.x)}, ${formatNumber(fp.z)}) to (${formatNumber(tp.x)}, ${formatNumber(tp.z)})`
  }

  const fenceLength = Number(Math.hypot(end[0] - start[0], end[1] - start[1]).toFixed(4))
  if (fenceLength < FENCE_MIN_LENGTH_M - 1e-4) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Fence length (${formatNumber(fenceLength)} m) is shorter than minimum ${formatNumber(FENCE_MIN_LENGTH_M)} m.`,
        `Increase fence length or distance between from_point and to_point to at least ${formatNumber(FENCE_MIN_LENGTH_M)} m.`,
      ),
    }
  }

  let gatePlan: ResolvedFencePlacement['gatePlan']
  if (bss.gate) {
    const gate = bss.gate
    if (gate.width > fenceLength - GATE_POST_CLEARANCE_M + 1e-4) {
      return {
        ok: false,
        error: toolError(
          'gate_too_wide',
          `Gate width (${formatNumber(gate.width)} m) is too wide for a ${formatNumber(roundToGrid(fenceLength))} m fence (at least ${formatNumber(GATE_POST_CLEARANCE_M)} m post clearance is required).`,
          `Reduce gate.width to at most ${formatNumber(Math.max(GATE_MIN_WIDTH_M, roundToGrid(fenceLength - GATE_POST_CLEARANCE_M)))} m, or lengthen the fence.`,
        ),
      }
    }

    const dx = end[0] - start[0]
    const dz = end[1] - start[1]
    const isH = Math.abs(dz) <= 1e-3
    const isV = Math.abs(dx) <= 1e-3

    if (gate.align !== 'center') {
      if (isH && gate.align !== 'west' && gate.align !== 'east') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `gate.align "${gate.align}" does not match an east-west fence.`,
            'Use gate.align "center", "west", or "east" on a horizontal fence.',
          ),
        }
      }
      if (isV && gate.align !== 'north' && gate.align !== 'south') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `gate.align "${gate.align}" does not match a north-south fence.`,
            'Use gate.align "center", "north", or "south" on a vertical fence.',
          ),
        }
      }
      if (!isH && !isV) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `gate.align "${gate.align}" cannot be used on a diagonal fence.`,
            'Use gate.align: "center" for diagonal fences.',
          ),
        }
      }
    }

    const gOff = gate.offset ?? (gate.align === 'center' ? 0 : 0.2)
    let center: number
    if (gate.align === 'center') {
      center = fenceLength / 2 + gOff
    } else {
      const alignedToStart =
        (isH && ((gate.align === 'west' && dx >= 0) || (gate.align === 'east' && dx < 0))) ||
        (isV && ((gate.align === 'north' && dz >= 0) || (gate.align === 'south' && dz < 0)))
      center = alignedToStart ? gOff + gate.width / 2 : fenceLength - gOff - gate.width / 2
    }

    if (
      center - gate.width / 2 < GATE_POST_CLEARANCE_M / 2 - 1e-4 ||
      center + gate.width / 2 > fenceLength - GATE_POST_CLEARANCE_M / 2 + 1e-4
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Gate (${formatNumber(gate.width)} m, align "${gate.align}"${gOff ? `, offset ${formatNumber(gOff)} m` : ''}) extends past the fence post clearance.`,
          'Adjust gate.offset or gate.width so at least 0.1 m remains on each end of the fence.',
        ),
      }
    }

    gatePlan = {
      center: Number(center.toFixed(4)),
      width: gate.width,
      leafType: gate.leaf,
    }
  }

  return {
    ok: true,
    value: {
      start,
      end,
      length: roundToGrid(fenceLength),
      height: bss.height!,
      bss,
      locationSummary,
      gatePlan,
    },
  }
}

export type ReconciledFence = {
  style: AiFenceStyle
  base?: AiFenceBase
  length: number
  height: number
  gateSummary?: string
  bss: FenceBssObject
}

function pointsClose(
  a: readonly [number, number],
  b: readonly [number, number],
  eps = 0.05,
): boolean {
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps
}

function endpointsMatch(
  s1: readonly [number, number],
  e1: readonly [number, number],
  s2: readonly [number, number],
  e2: readonly [number, number],
): boolean {
  return (
    (pointsClose(s1, s2) && pointsClose(e1, e2)) || (pointsClose(s1, e2) && pointsClose(e1, s2))
  )
}

export function getFenceGates(
  fence: FenceNode,
  nodes: Readonly<Record<string, AnyNode>>,
): FenceGateNode[] {
  return fence.children
    .map((id) => nodes[id])
    .filter((child): child is FenceGateNode => child?.type === 'fence-gate')
}

export function reconcileFenceBss(params: {
  entry: FenceEntry
  operations: SceneOperations
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}): ReconciledFence {
  const { entry, operations, targetFloor, orderedFloors, lotBounds } = params
  const nodes = operations.getNodes() as Readonly<Record<string, AnyNode>>

  const style: AiFenceStyle =
    entry.kind === 'wall'
      ? 'wall'
      : entry.kind === 'railing'
        ? entry.node.railing?.style === 'metal'
          ? 'metal'
          : 'glass'
        : (entry.node.style as AiFenceStyle)
  const base: AiFenceBase | undefined =
    entry.kind === 'fence' ? (entry.node.baseStyle as AiFenceBase) : undefined

  const start = entry.node.start
  const end = entry.node.end
  const actualLength = roundToGrid(Math.hypot(end[0] - start[0], end[1] - start[1]))
  const actualHeight = roundToGrid(entry.node.height ?? defaultFenceHeightForFloor(targetFloor))
  const gates = entry.kind === 'fence' ? getFenceGates(entry.node, nodes) : []
  const primaryGate = gates[0]
  const gateSummary = primaryGate
    ? `${primaryGate.leafType ?? 'single'} gate ${formatNumber(roundToGrid(primaryGate.width))} m`
    : undefined

  const rawBss = entry.node.metadata?.bss
  if (isPlainObject(rawBss)) {
    const validated = validateAndNormalizeFenceBss(rawBss, style, targetFloor, {
      allowStripGate: true,
    })
    if (validated.ok) {
      const resolved = resolveFencePlacement({
        validated: validated.value,
        operations,
        targetFloor,
        orderedFloors,
        lotBounds,
      })
      if (
        resolved.ok &&
        endpointsMatch(start, end, resolved.value.start, resolved.value.end) &&
        Math.abs(actualHeight - resolved.value.height) <= 0.05
      ) {
        const reconciledBss: FenceBssObject = {
          ...resolved.value.bss,
          height: actualHeight,
        }
        if (primaryGate) {
          reconciledBss.gate = {
            ...(reconciledBss.gate ?? { align: 'center' }),
            width: roundToGrid(primaryGate.width),
            leaf: (primaryGate.leafType ?? 'single') as GateLeaf,
          }
        } else {
          delete reconciledBss.gate
        }
        return {
          style,
          ...(base ? { base } : {}),
          length: actualLength,
          height: actualHeight,
          ...(gateSummary ? { gateSummary } : {}),
          bss: reconciledBss,
        }
      }
    }
  }

  const fp: FencePointBss = {
    x: roundToGrid(start[0] - lotBounds.minX),
    z: roundToGrid(lotBounds.maxZ - start[1]),
  }
  const tp: FencePointBss = {
    x: roundToGrid(end[0] - lotBounds.minX),
    z: roundToGrid(lotBounds.maxZ - end[1]),
  }
  const fallbackBss: FenceBssObject = {
    from_point: fp,
    to_point: tp,
    height: actualHeight,
    ...(primaryGate
      ? {
          gate: {
            width: roundToGrid(primaryGate.width),
            leaf: (primaryGate.leafType ?? 'single') as GateLeaf,
            align: 'center',
          },
        }
      : {}),
  }

  return {
    style,
    ...(base ? { base } : {}),
    length: actualLength,
    height: actualHeight,
    ...(gateSummary ? { gateSummary } : {}),
    bss: fallbackBss,
  }
}
