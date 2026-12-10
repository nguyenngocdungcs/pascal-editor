import type { LevelNode, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import {
  DEFAULT_EXTERIOR_WALL_THICKNESS_M,
  formatNumber,
  LOT_MAX_M,
  ROOM_MIN_SIZE_M,
  roundToGrid,
} from '../../helpers/units'
import { getFloorLabel } from '../floors/helpers'

export const BssDirectionSchema = z.enum(['north', 'south', 'east', 'west'])
export type BssDirection = z.infer<typeof BssDirectionSchema>

export const BssFromEdgeSchema = z.enum([
  'lot north edge',
  'lot south edge',
  'lot east edge',
  'lot west edge',
])
export type BssFromEdge = z.infer<typeof BssFromEdgeSchema>

export const BssAlignSchema = z.enum([
  'west',
  'east',
  'north',
  'south',
  'center',
  'north-west',
  'north-east',
  'south-west',
  'south-east',
])
export type BssAlign = z.infer<typeof BssAlignSchema>

export const BssAtSchema = z
  .object({
    x: z.number().finite(),
    z: z.number().finite(),
  })
  .strict()
export type BssAt = z.infer<typeof BssAtSchema>

export const BssSizeSchema = z.union([z.number().finite(), z.literal('full')])
export type BssSize = z.infer<typeof BssSizeSchema>

export const BssSchema = z
  .object({
    width: BssSizeSchema.optional(),
    depth: BssSizeSchema.optional(),
    in: z.string().min(1).optional(),
    north_of: z.string().min(1).optional(),
    south_of: z.string().min(1).optional(),
    east_of: z.string().min(1).optional(),
    west_of: z.string().min(1).optional(),
    from: BssFromEdgeSchema.optional(),
    above: z.string().min(1).optional(),
    at: BssAtSchema.optional(),
    gap: z.number().finite().min(0).optional(),
    align: BssAlignSchema.optional(),
    outdoor: z.boolean().optional(),
    open_sides: z.array(BssDirectionSchema).optional(),
    open_to: z.array(z.string().min(1)).optional(),
    mezzanine: z.boolean().optional(),
    host_room: z.string().min(1).optional(),
  })
  .strict()

export type BssObject = z.infer<typeof BssSchema>

/**
 * MCP input schema for `bss` exposing every valid BSS property for client discovery,
 * while passing unknown/forbidden direction keys through so handlers return structured
 * `invalid_direction` / `invalid_placement` / `invalid_size` errors.
 */
export const BssInputSchema = z
  .object({
    width: z
      .union([z.number(), z.literal('full')])
      .optional()
      .describe(
        'East-west width in meters (>= 0.6) or "full" for usable lot width (or parent room width when using "in").',
      ),
    depth: z
      .union([z.number(), z.literal('full')])
      .optional()
      .describe(
        'North-south depth in meters (>= 0.6) or "full" for usable lot depth (or parent room depth when using "in").',
      ),
    in: z
      .string()
      .optional()
      .describe(
        'Nest this room inside an existing parent room on the same floor (top-down design, e.g. WC inside "Master Bedroom" or shaft inside "Living & Kitchen").',
      ),
    north_of: z.string().optional().describe('Place touching the north side of this room.'),
    south_of: z.string().optional().describe('Place touching the south side of this room.'),
    east_of: z.string().optional().describe('Place touching the east side of this room.'),
    west_of: z.string().optional().describe('Place touching the west side of this room.'),
    from: z
      .string()
      .optional()
      .describe(
        'Place relative to a lot edge: "lot north edge", "lot south edge", "lot east edge", or "lot west edge".',
      ),
    above: z.string().optional().describe('Align directly above this room on the floor below.'),
    at: z
      .object({ x: z.number(), z: z.number() })
      .optional()
      .describe('Fallback southwest corner coordinates in meters from the lot southwest corner.'),
    gap: z
      .number()
      .optional()
      .describe(
        'Clear gap in meters from the anchor (or inset from parent room edges when using "in"). Defaults to 0.',
      ),
    align: z
      .string()
      .optional()
      .describe(
        'Alignment: "west", "east", "north", "south", "center", or corners ("north-west", "north-east", "south-west", "south-east") when using "in" (defaults to "north-west").',
      ),
    outdoor: z
      .boolean()
      .optional()
      .describe('Outdoor space without ceiling (yard/terrace). Defaults to false.'),
    open_sides: z
      .array(z.string())
      .optional()
      .describe(
        'Wall sides to leave open without a physical wall ("north", "south", "east", "west"), replaced by invisible room separators.',
      ),
    open_to: z
      .array(z.string())
      .optional()
      .describe(
        'Names of adjacent rooms on the same floor to open a shared passage to, removing only the shared boundary wall segment.',
      ),
    mezzanine: z
      .boolean()
      .optional()
      .describe('Create a mezzanine inside host_room. Defaults to false.'),
    host_room: z
      .string()
      .optional()
      .describe('Host room name on the same floor (required when mezzanine is true).'),
  })
  .passthrough()

export const PRIMARY_ANCHOR_KEYS = [
  'in',
  'north_of',
  'south_of',
  'east_of',
  'west_of',
  'from',
  'above',
  'at',
] as const

export type PrimaryAnchorKey = (typeof PRIMARY_ANCHOR_KEYS)[number]

const VALID_BSS_KEYS = new Set<string>([
  'width',
  'depth',
  ...PRIMARY_ANCHOR_KEYS,
  'gap',
  'align',
  'outdoor',
  'open_sides',
  'open_to',
  'mezzanine',
  'host_room',
])

const ROOM_REF_KEYS = [
  'in',
  'north_of',
  'south_of',
  'east_of',
  'west_of',
  'above',
  'host_room',
] as const

const FORBIDDEN_DIRECTION_RE = /\b(left|right|front|back)\b|^(left|right|front|back)_of$/i

export type Rect2D = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

export type LotBounds = {
  width: number
  depth: number
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  innerMinX: number
  innerMaxX: number
  innerMinZ: number
  innerMaxZ: number
}

export function polygonBounds(polygon: readonly [number, number][]): Rect2D {
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

/**
 * Compute the union bounding box of `room.polygon` together with all of its
 * nested descendants (`bss.in` chain on the same floor, with cycle guard).
 * Needed because Pascal slices a parent room's polygon when full-width or
 * corner-nested child rooms are carved out of it.
 */
export function getRoomEnvelopeBounds(room: ZoneNode, floorRooms: readonly ZoneNode[]): Rect2D {
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY

  const expand = (poly: readonly [number, number][]) => {
    if (poly.length < 3) return
    const b = polygonBounds(poly)
    if (b.minX < minX) minX = b.minX
    if (b.maxX > maxX) maxX = b.maxX
    if (b.minZ < minZ) minZ = b.minZ
    if (b.maxZ > maxZ) maxZ = b.maxZ
  }

  expand(room.polygon)

  const visitedIds = new Set<string>([room.id])
  const queueNames = new Set<string>([normalizeName(room.name)])
  let added = true
  while (added) {
    added = false
    for (const candidate of floorRooms) {
      if (visitedIds.has(candidate.id)) continue
      const rawBss = candidate.metadata?.bss
      if (!isPlainObject(rawBss) || typeof rawBss.in !== 'string') continue
      if (!queueNames.has(normalizeName(rawBss.in))) continue
      visitedIds.add(candidate.id)
      queueNames.add(normalizeName(candidate.name))
      expand(candidate.polygon)
      added = true
    }
  }

  if (!Number.isFinite(minX)) {
    return polygonBounds(room.polygon)
  }
  return { minX, maxX, minZ, maxZ }
}

export function computeLotBounds(lotWidth: number, lotDepth: number): LotBounds {
  const halfW = Number((lotWidth / 2).toFixed(4))
  const halfD = Number((lotDepth / 2).toFixed(4))
  const wallHalf = DEFAULT_EXTERIOR_WALL_THICKNESS_M / 2
  return {
    width: lotWidth,
    depth: lotDepth,
    minX: -halfW,
    maxX: halfW,
    minZ: -halfD,
    maxZ: halfD,
    innerMinX: Number((-halfW + wallHalf).toFixed(4)),
    innerMaxX: Number((halfW - wallHalf).toFixed(4)),
    innerMinZ: Number((-halfD + wallHalf).toFixed(4)),
    innerMaxZ: Number((halfD - wallHalf).toFixed(4)),
  }
}

export function rectToPolygon(rect: Rect2D): [number, number][] {
  return [
    [rect.minX, rect.minZ],
    [rect.maxX, rect.minZ],
    [rect.maxX, rect.maxZ],
    [rect.minX, rect.maxZ],
  ]
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidDirectionError(term: string): ToolErrorResult {
  return toolError(
    'invalid_direction',
    `Direction "${term}" is not allowed.`,
    'Use only cardinal directions: north, south, east, west (e.g. north_of, "lot south edge", align: "west").',
  )
}

function normalizeRoomAlign(rawAlign: string): string {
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

const CORNER_ALIGNS = new Set<BssAlign>(['north-west', 'north-east', 'south-west', 'south-east'])

function isHorizontalAnchor(bss: Record<string, unknown>): boolean {
  return (
    bss.north_of !== undefined ||
    bss.south_of !== undefined ||
    bss.from === 'lot north edge' ||
    bss.from === 'lot south edge'
  )
}

function isVerticalAnchor(bss: Record<string, unknown>): boolean {
  return (
    bss.east_of !== undefined ||
    bss.west_of !== undefined ||
    bss.from === 'lot east edge' ||
    bss.from === 'lot west edge'
  )
}

/**
 * Validate raw `bss` input (already merged in update mode) and return a normalized `BssObject`.
 */
export function validateAndNormalizeBss(
  rawInput: unknown,
): { ok: true; bss: BssObject } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss must be a JSON object.',
        'Pass a bss object with size and placement keys (e.g. {"width":"full","depth":5,"from":"lot south edge"}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (FORBIDDEN_DIRECTION_RE.test(key)) {
      return { ok: false, error: invalidDirectionError(key) }
    }
    if (!VALID_BSS_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Unknown bss key "${key}".`,
          `Use only valid bss keys: ${[...VALID_BSS_KEYS].join(', ')}.`,
        ),
      }
    }
  }

  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawInput)) {
    if (value === undefined) continue
    normalized[key] = value
  }

  if (typeof normalized.from === 'string') {
    if (FORBIDDEN_DIRECTION_RE.test(normalized.from)) {
      return { ok: false, error: invalidDirectionError(normalized.from) }
    }
    normalized.from = normalized.from.trim().toLowerCase()
  }

  if (typeof normalized.align === 'string') {
    if (FORBIDDEN_DIRECTION_RE.test(normalized.align)) {
      return { ok: false, error: invalidDirectionError(normalized.align) }
    }
    normalized.align = normalizeRoomAlign(normalized.align)
  }

  for (const key of ROOM_REF_KEYS) {
    if (normalized[key] !== undefined) {
      if (typeof normalized[key] !== 'string' || normalized[key].trim().length === 0) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${key}" must be a non-empty room name.`,
            `Pass the name of an existing room for "${key}".`,
          ),
        }
      }
      normalized[key] = normalized[key].trim()
    }
  }

  const anchors = PRIMARY_ANCHOR_KEYS.filter((key) => normalized[key] !== undefined)
  if (anchors.length === 0) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss is missing a primary placement anchor.',
        'Include exactly one of: in, north_of, south_of, east_of, west_of, from, above, or at.',
      ),
    }
  }
  if (anchors.length > 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Conflicting placement anchors in bss: ${anchors.join(', ')}.`,
        'Use only one primary placement anchor: in, north_of, south_of, east_of, west_of, from, above, or at.',
      ),
    }
  }

  if (normalized.from !== undefined) {
    const parsedFrom = BssFromEdgeSchema.safeParse(normalized.from)
    if (!parsedFrom.success) {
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

  if (normalized.at !== undefined) {
    const parsedAt = BssAtSchema.safeParse(normalized.at)
    if (!parsedAt.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          'Invalid "at" coordinates in bss.',
          'Pass at as { x: number, z: number } in meters from the lot south-west corner.',
        ),
      }
    }
    normalized.at = {
      x: roundToGrid(parsedAt.data.x),
      z: roundToGrid(parsedAt.data.z),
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
          'Pass gap as a non-negative number in meters (e.g. 0 or 2.0).',
        ),
      }
    }
    if (normalized.gap > 0 && (normalized.at !== undefined || normalized.above !== undefined)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          'gap cannot be combined with "at" or "above".',
          'Use gap only with in, from, or *_of anchors, or set gap to 0.',
        ),
      }
    }
    normalized.gap = roundToGrid(normalized.gap)
  }

  if (normalized.align !== undefined) {
    const parsedAlign = BssAlignSchema.safeParse(normalized.align)
    if (!parsedAlign.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Invalid align "${String(normalized.align)}".`,
          normalized.in !== undefined
            ? 'Use one of: "north-west", "north-east", "south-west", "south-east", "north", "south", "east", "west", or "center".'
            : 'Use one of: "west", "east", "north", "south", "center".',
        ),
      }
    }
    const align = parsedAlign.data
    if (normalized.in === undefined && CORNER_ALIGNS.has(align)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Corner align "${align}" is only valid when placing a nested room with "in".`,
          'Use "west", "east", "north", "south", or "center", or anchor the room with "in".',
        ),
      }
    }
    if (isHorizontalAnchor(normalized) && (align === 'north' || align === 'south')) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `align "${align}" is incompatible with north/south placement.`,
          'Use align "west", "east", or "center" along a north/south edge.',
        ),
      }
    }
    if (isVerticalAnchor(normalized) && (align === 'west' || align === 'east')) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `align "${align}" is incompatible with east/west placement.`,
          'Use align "north", "south", or "center" along an east/west edge.',
        ),
      }
    }
    if (normalized.at !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          'align cannot be used with "at".',
          'Remove align when positioning directly with at.',
        ),
      }
    }
  }

  if (normalized.outdoor !== undefined && typeof normalized.outdoor !== 'boolean') {
    return {
      ok: false,
      error: toolError('invalid_placement', '"outdoor" must be a boolean.', 'Pass true or false.'),
    }
  }
  if (normalized.open_sides !== undefined) {
    if (!Array.isArray(normalized.open_sides)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"open_sides" must be an array of cardinal directions.',
          'Pass open_sides as an array containing "north", "south", "east", and/or "west" (e.g. ["south"]).',
        ),
      }
    }
    const deduped: BssDirection[] = []
    const seen = new Set<string>()
    for (const rawEntry of normalized.open_sides) {
      if (typeof rawEntry !== 'string') {
        return {
          ok: false,
          error: toolError(
            'invalid_direction',
            `Invalid open_sides direction "${String(rawEntry)}".`,
            'Use only cardinal directions: "north", "south", "east", "west".',
          ),
        }
      }
      const trimmed = rawEntry.trim()
      if (FORBIDDEN_DIRECTION_RE.test(trimmed)) {
        return { ok: false, error: invalidDirectionError(trimmed) }
      }
      const lower = trimmed.toLowerCase()
      const parsedDir = BssDirectionSchema.safeParse(lower)
      if (!parsedDir.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_direction',
            `Invalid open_sides direction "${rawEntry}".`,
            'Use only cardinal directions: "north", "south", "east", "west".',
          ),
        }
      }
      if (!seen.has(parsedDir.data)) {
        seen.add(parsedDir.data)
        deduped.push(parsedDir.data)
      }
    }
    if (deduped.length === 0) {
      delete normalized.open_sides
    } else {
      normalized.open_sides = deduped
    }
  }
  if (normalized.open_to !== undefined) {
    if (!Array.isArray(normalized.open_to)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"open_to" must be an array of room names.',
          'Pass open_to as an array of adjacent room names (e.g. ["Back Hall 2"]).',
        ),
      }
    }
    const dedupedOpenTo: string[] = []
    const seenOpenTo = new Set<string>()
    for (const rawEntry of normalized.open_to) {
      if (typeof rawEntry !== 'string' || rawEntry.trim().length === 0) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            '"open_to" entries must be non-empty room names.',
            'Pass valid room names in open_to (e.g. ["Back Hall 2"]).',
          ),
        }
      }
      const trimmed = rawEntry.trim()
      const key = normalizeName(trimmed)
      if (!seenOpenTo.has(key)) {
        seenOpenTo.add(key)
        dedupedOpenTo.push(trimmed)
      }
    }
    if (dedupedOpenTo.length === 0) {
      delete normalized.open_to
    } else {
      normalized.open_to = dedupedOpenTo
    }
  }
  if (normalized.mezzanine !== undefined && typeof normalized.mezzanine !== 'boolean') {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        '"mezzanine" must be a boolean.',
        'Pass true or false.',
      ),
    }
  }

  if (normalized.mezzanine === true && normalized.host_room === undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'A mezzanine requires "host_room".',
        'Set host_room to the name of the enclosing room on the same floor.',
      ),
    }
  }
  if (normalized.mezzanine !== true && normalized.host_room !== undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        '"host_room" is only valid when mezzanine is true.',
        'Set mezzanine: true or remove host_room.',
      ),
    }
  }
  if (normalized.mezzanine === true && normalized.outdoor === true) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'A mezzanine cannot be marked outdoor.',
        'Remove outdoor: true or set mezzanine: false.',
      ),
    }
  }

  const requiresDimensions = normalized.above === undefined
  for (const dimKey of ['width', 'depth'] as const) {
    const rawDim = normalized[dimKey]
    if (rawDim === undefined) {
      if (requiresDimensions) {
        return {
          ok: false,
          error: toolError(
            'invalid_size',
            `Missing "${dimKey}" in bss.`,
            `Pass ${dimKey} >= ${formatNumber(ROOM_MIN_SIZE_M)} m or "full".`,
          ),
        }
      }
      continue
    }
    if (typeof rawDim === 'string') {
      if (rawDim.trim().toLowerCase() !== 'full') {
        return {
          ok: false,
          error: toolError(
            'invalid_size',
            `Invalid ${dimKey} "${rawDim}".`,
            `Pass ${dimKey} as a number >= ${formatNumber(ROOM_MIN_SIZE_M)} m or "full".`,
          ),
        }
      }
      normalized[dimKey] = 'full'
    } else if (
      typeof rawDim !== 'number' ||
      !Number.isFinite(rawDim) ||
      rawDim < ROOM_MIN_SIZE_M ||
      rawDim > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Room ${dimKey} (${String(rawDim)} m) must be between ${formatNumber(ROOM_MIN_SIZE_M)} and ${formatNumber(LOT_MAX_M)} m.`,
          `Pass ${dimKey} >= ${formatNumber(ROOM_MIN_SIZE_M)} m or "full".`,
        ),
      }
    } else {
      normalized[dimKey] = roundToGrid(rawDim)
    }
  }

  const parsed = BssSchema.safeParse(normalized)
  if (!parsed.success) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        parsed.error.issues[0]?.message ?? 'Invalid bss object.',
        'Check bss keys and types and try again.',
      ),
    }
  }

  return { ok: true, bss: parsed.data }
}

export type ResolveRectContext = {
  lotBounds: LotBounds
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  allRooms: readonly ZoneNode[]
  /** Room name being created or updated (used in bounds error messages). */
  roomName?: string
  /** Room ID being updated (excluded as self-reference). */
  excludeRoomId?: string
}

export type ResolvedPlacement = {
  rect: Rect2D
  width: number
  depth: number
  area: number
  appliedAlign?: BssAlign
  appliedGap?: number
}

function unknownRoomRefError(
  refName: string,
  candidates: readonly ZoneNode[],
  contextHint?: string,
): ToolErrorResult {
  const names = candidates.map((r) => r.name)
  const closest = findClosestNames(refName, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available rooms: ${names.map((n) => `"${n}"`).join(', ')}.`
        : (contextHint ?? 'Create the referenced room first.')
  return toolError('unknown_name', `No room has the name "${refName}".`, fix)
}

export function resolveBssRect(
  bss: BssObject,
  ctx: ResolveRectContext,
): { ok: true; resolved: ResolvedPlacement } | { ok: false; error: ToolErrorResult } {
  const { lotBounds, targetFloor, orderedFloors, allRooms, excludeRoomId, roomName } = ctx
  const isOutdoor = bss.outdoor === true
  const isMezzanine = bss.mezzanine === true
  const allFloorRooms = allRooms.filter((r) => r.parentId === targetFloor.id)
  const sameFloorRooms = allFloorRooms.filter((r) => r.id !== excludeRoomId)

  let hostBounds: Rect2D | null = null
  if (isMezzanine && bss.host_room) {
    const targetKey = normalizeName(bss.host_room)
    const hostSameFloor = sameFloorRooms.find((r) => normalizeName(r.name) === targetKey)
    if (!hostSameFloor) {
      const elsewhere = allRooms.find(
        (r) => r.id !== excludeRoomId && normalizeName(r.name) === targetKey,
      )
      if (elsewhere) {
        const hostFloor = orderedFloors.find((f) => f.id === elsewhere.parentId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Host room "${elsewhere.name}" is on ${hostFloor ? getFloorLabel(hostFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
            `Place the mezzanine on ${hostFloor ? getFloorLabel(hostFloor) : 'the same floor as the host room'}, or pick a host room on ${getFloorLabel(targetFloor)}.`,
          ),
        }
      }
      return {
        ok: false,
        error: unknownRoomRefError(
          bss.host_room,
          sameFloorRooms,
          `Create "${bss.host_room}" on ${getFloorLabel(targetFloor)} first.`,
        ),
      }
    }
    if (hostSameFloor.floor?.support === 'open') {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Room "${hostSameFloor.name}" is itself a mezzanine and cannot host another mezzanine.`,
          'Choose a standard enclosed room as host_room.',
        ),
      }
    }
    hostBounds = getRoomEnvelopeBounds(hostSameFloor, allFloorRooms)
  }

  const usableMinX = hostBounds ? hostBounds.minX : isOutdoor ? lotBounds.minX : lotBounds.innerMinX
  const usableMaxX = hostBounds ? hostBounds.maxX : isOutdoor ? lotBounds.maxX : lotBounds.innerMaxX
  const usableMinZ = hostBounds ? hostBounds.minZ : isOutdoor ? lotBounds.minZ : lotBounds.innerMinZ
  const usableMaxZ = hostBounds ? hostBounds.maxZ : isOutdoor ? lotBounds.maxZ : lotBounds.innerMaxZ

  // Note: for outdoor rooms on a lot, width: "full" defaults to the interior wall centerline width
  // (4.8 m on 5.0 m lot) so outdoor yards align with walled house rooms unless host-bounded.
  const fullMinX = hostBounds ? hostBounds.minX : lotBounds.innerMinX
  const fullMaxX = hostBounds ? hostBounds.maxX : lotBounds.innerMaxX
  const fullMinZ = hostBounds ? hostBounds.minZ : lotBounds.innerMinZ
  const fullMaxZ = hostBounds ? hostBounds.maxZ : lotBounds.innerMaxZ

  const gap = bss.gap ?? 0
  let minX = 0
  let maxX = 0
  let minZ = 0
  let maxZ = 0
  let appliedAlign: BssAlign | undefined = bss.align
  const appliedGap: number | undefined =
    bss.in !== undefined ||
    bss.from !== undefined ||
    bss.north_of !== undefined ||
    bss.south_of !== undefined ||
    bss.east_of !== undefined ||
    bss.west_of !== undefined
      ? gap
      : undefined

  const alignHorizontalX = (spanMinX: number, spanMaxX: number, w: number, align: BssAlign) => {
    if (align === 'east') {
      const rx = roundToGrid(spanMaxX)
      return [roundToGrid(rx - w), rx] as const
    }
    if (align === 'center') {
      const cx = (spanMinX + spanMaxX) / 2
      const lx = roundToGrid(cx - w / 2)
      return [lx, roundToGrid(lx + w)] as const
    }
    const lx = roundToGrid(spanMinX)
    return [lx, roundToGrid(lx + w)] as const
  }

  const alignVerticalZ = (spanMinZ: number, spanMaxZ: number, d: number, align: BssAlign) => {
    if (align === 'north') {
      const tz = roundToGrid(spanMinZ)
      return [tz, roundToGrid(tz + d)] as const
    }
    if (align === 'center') {
      const cz = (spanMinZ + spanMaxZ) / 2
      const tz = roundToGrid(cz - d / 2)
      return [tz, roundToGrid(tz + d)] as const
    }
    const bz = roundToGrid(spanMaxZ)
    return [roundToGrid(bz - d), bz] as const
  }

  if (bss.in !== undefined) {
    const refKey = normalizeName(bss.in)
    const parentRoom = sameFloorRooms.find((r) => normalizeName(r.name) === refKey)
    if (!parentRoom) {
      const elsewhere = allRooms.find(
        (r) => r.id !== excludeRoomId && normalizeName(r.name) === refKey,
      )
      if (elsewhere) {
        const otherFloor = orderedFloors.find((f) => f.id === elsewhere.parentId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Room "${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
            `Place this room inside a room on ${getFloorLabel(targetFloor)}.`,
          ),
        }
      }
      return {
        ok: false,
        error: unknownRoomRefError(
          bss.in,
          sameFloorRooms,
          `Create "${bss.in}" on ${getFloorLabel(targetFloor)} first.`,
        ),
      }
    }
    if (isOutdoor && parentRoom.hasCeiling !== false) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Cannot place outdoor room inside indoor room "${parentRoom.name}".`,
          `Set outdoor: false, or place the outdoor space adjacent to "${parentRoom.name}" using north_of/south_of/east_of/west_of.`,
        ),
      }
    }
    if (parentRoom.floor?.support === 'open' && !isMezzanine) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Room "${parentRoom.name}" is a mezzanine and cannot contain nested rooms via "in".`,
          'Nest rooms inside a standard enclosed room instead.',
        ),
      }
    }

    const parentRect = getRoomEnvelopeBounds(parentRoom, allFloorRooms)
    const align: BssAlign = bss.align ?? 'north-west'
    appliedAlign = align
    const effectiveGap = align === 'center' ? 0 : gap

    const innerMinX =
      align === 'west' || align === 'north-west' || align === 'south-west'
        ? parentRect.minX + effectiveGap
        : parentRect.minX
    const innerMaxX =
      align === 'east' || align === 'north-east' || align === 'south-east'
        ? parentRect.maxX - effectiveGap
        : parentRect.maxX
    const innerMinZ =
      align === 'north' || align === 'north-west' || align === 'north-east'
        ? parentRect.minZ + effectiveGap
        : parentRect.minZ
    const innerMaxZ =
      align === 'south' || align === 'south-west' || align === 'south-east'
        ? parentRect.maxZ - effectiveGap
        : parentRect.maxZ

    if (bss.width === 'full') {
      minX = roundToGrid(innerMinX)
      maxX = roundToGrid(innerMaxX)
    } else {
      const w = bss.width as number
      if (align === 'east' || align === 'north-east' || align === 'south-east') {
        maxX = roundToGrid(innerMaxX)
        minX = roundToGrid(maxX - w)
      } else if (align === 'center' || align === 'north' || align === 'south') {
        const cx = (innerMinX + innerMaxX) / 2
        minX = roundToGrid(cx - w / 2)
        maxX = roundToGrid(minX + w)
      } else {
        minX = roundToGrid(innerMinX)
        maxX = roundToGrid(minX + w)
      }
    }

    if (bss.depth === 'full') {
      minZ = roundToGrid(innerMinZ)
      maxZ = roundToGrid(innerMaxZ)
    } else {
      const d = bss.depth as number
      if (align === 'south' || align === 'south-west' || align === 'south-east') {
        maxZ = roundToGrid(innerMaxZ)
        minZ = roundToGrid(maxZ - d)
      } else if (align === 'center' || align === 'west' || align === 'east') {
        const cz = (innerMinZ + innerMaxZ) / 2
        minZ = roundToGrid(cz - d / 2)
        maxZ = roundToGrid(minZ + d)
      } else {
        minZ = roundToGrid(innerMinZ)
        maxZ = roundToGrid(minZ + d)
      }
    }

    const availW = Math.max(0, roundToGrid(innerMaxX - innerMinX))
    const availD = Math.max(0, roundToGrid(innerMaxZ - innerMinZ))
    const reqW = roundToGrid(maxX - minX)
    const reqD = roundToGrid(maxZ - minZ)
    if (
      minX < parentRect.minX - 1e-4 ||
      maxX > parentRect.maxX + 1e-4 ||
      minZ < parentRect.minZ - 1e-4 ||
      maxZ > parentRect.maxZ + 1e-4
    ) {
      const childLabel = roomName?.trim() ? `"${roomName.trim()}"` : 'Child room'
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `${childLabel} (${formatNumber(reqW)} x ${formatNumber(reqD)} m) exceeds "${parentRoom.name}" bounds (max ${formatNumber(availW)} x ${formatNumber(availD)} m).`,
          `Reduce width to at most ${formatNumber(availW)} m, depth to at most ${formatNumber(availD)} m, or reduce gap inside "${parentRoom.name}".`,
        ),
      }
    }
  } else if (bss.from !== undefined) {
    if (bss.from === 'lot south edge' || bss.from === 'lot north edge') {
      const align: BssAlign = bss.align ?? 'west'
      appliedAlign = align
      if (bss.width === 'full') {
        minX = roundToGrid(fullMinX)
        maxX = roundToGrid(fullMaxX)
      } else {
        ;[minX, maxX] = alignHorizontalX(fullMinX, fullMaxX, bss.width as number, align)
      }
      if (bss.from === 'lot south edge') {
        maxZ = gap === 0 ? roundToGrid(usableMaxZ) : roundToGrid(lotBounds.maxZ - gap)
        minZ =
          bss.depth === 'full' ? roundToGrid(usableMinZ) : roundToGrid(maxZ - (bss.depth as number))
      } else {
        minZ = gap === 0 ? roundToGrid(usableMinZ) : roundToGrid(lotBounds.minZ + gap)
        maxZ =
          bss.depth === 'full' ? roundToGrid(usableMaxZ) : roundToGrid(minZ + (bss.depth as number))
      }
    } else {
      const align: BssAlign = bss.align ?? 'south'
      appliedAlign = align
      if (bss.depth === 'full') {
        minZ = roundToGrid(fullMinZ)
        maxZ = roundToGrid(fullMaxZ)
      } else {
        ;[minZ, maxZ] = alignVerticalZ(fullMinZ, fullMaxZ, bss.depth as number, align)
      }
      if (bss.from === 'lot west edge') {
        minX = gap === 0 ? roundToGrid(usableMinX) : roundToGrid(lotBounds.minX + gap)
        maxX =
          bss.width === 'full' ? roundToGrid(usableMaxX) : roundToGrid(minX + (bss.width as number))
      } else {
        maxX = gap === 0 ? roundToGrid(usableMaxX) : roundToGrid(lotBounds.maxX - gap)
        minX =
          bss.width === 'full' ? roundToGrid(usableMinX) : roundToGrid(maxX - (bss.width as number))
      }
    }
  } else if (
    bss.north_of !== undefined ||
    bss.south_of !== undefined ||
    bss.east_of !== undefined ||
    bss.west_of !== undefined
  ) {
    const refName = (bss.north_of ?? bss.south_of ?? bss.east_of ?? bss.west_of)!
    const refKey = normalizeName(refName)
    const anchorRoom = sameFloorRooms.find((r) => normalizeName(r.name) === refKey)
    if (!anchorRoom) {
      const elsewhere = allRooms.find(
        (r) => r.id !== excludeRoomId && normalizeName(r.name) === refKey,
      )
      if (elsewhere) {
        const otherFloor = orderedFloors.find((f) => f.id === elsewhere.parentId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Room "${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
            `Place this room relative to a room on ${getFloorLabel(targetFloor)}, or use "above" for a room on the floor below.`,
          ),
        }
      }
      return {
        ok: false,
        error: unknownRoomRefError(
          refName,
          sameFloorRooms,
          `Create "${refName}" on ${getFloorLabel(targetFloor)} first.`,
        ),
      }
    }
    const anchor = getRoomEnvelopeBounds(anchorRoom, allFloorRooms)
    if (bss.north_of !== undefined || bss.south_of !== undefined) {
      const align: BssAlign = bss.align ?? 'west'
      appliedAlign = align
      if (bss.width === 'full') {
        minX = roundToGrid(fullMinX)
        maxX = roundToGrid(fullMaxX)
      } else {
        ;[minX, maxX] = alignHorizontalX(anchor.minX, anchor.maxX, bss.width as number, align)
      }
      if (bss.north_of !== undefined) {
        maxZ = roundToGrid(anchor.minZ - gap)
        minZ =
          bss.depth === 'full' ? roundToGrid(usableMinZ) : roundToGrid(maxZ - (bss.depth as number))
      } else {
        minZ = roundToGrid(anchor.maxZ + gap)
        maxZ =
          bss.depth === 'full' ? roundToGrid(usableMaxZ) : roundToGrid(minZ + (bss.depth as number))
      }
    } else {
      const align: BssAlign = bss.align ?? 'south'
      appliedAlign = align
      if (bss.depth === 'full') {
        minZ = roundToGrid(fullMinZ)
        maxZ = roundToGrid(fullMaxZ)
      } else {
        ;[minZ, maxZ] = alignVerticalZ(anchor.minZ, anchor.maxZ, bss.depth as number, align)
      }
      if (bss.east_of !== undefined) {
        minX = roundToGrid(anchor.maxX + gap)
        maxX =
          bss.width === 'full' ? roundToGrid(usableMaxX) : roundToGrid(minX + (bss.width as number))
      } else {
        maxX = roundToGrid(anchor.minX - gap)
        minX =
          bss.width === 'full' ? roundToGrid(usableMinX) : roundToGrid(maxX - (bss.width as number))
      }
    }
  } else if (bss.above !== undefined) {
    const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
    if (targetFloorIdx <= 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Cannot use "above" on ${getFloorLabel(targetFloor)} because there is no floor below it.`,
          'Use from, *_of, or at on floor 0, or place this room on floor 1 or higher.',
        ),
      }
    }
    const lowerFloor = orderedFloors[targetFloorIdx - 1]!
    const lowerRooms = allRooms.filter((r) => r.parentId === lowerFloor.id)
    const refKey = normalizeName(bss.above)
    const belowRoom = lowerRooms.find((r) => normalizeName(r.name) === refKey)
    if (!belowRoom) {
      const elsewhere = allRooms.find(
        (r) => r.id !== excludeRoomId && normalizeName(r.name) === refKey,
      )
      if (elsewhere) {
        const otherFloor = orderedFloors.find((f) => f.id === elsewhere.parentId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Room "${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(lowerFloor)} directly below.`,
            lowerRooms.length > 0
              ? `Use a room on ${getFloorLabel(lowerFloor)}: ${lowerRooms.map((r) => `"${r.name}"`).join(', ')}.`
              : `Create "${bss.above}" on ${getFloorLabel(lowerFloor)} first.`,
          ),
        }
      }
      return {
        ok: false,
        error: unknownRoomRefError(
          bss.above,
          lowerRooms,
          `Create "${bss.above}" on ${getFloorLabel(lowerFloor)} first.`,
        ),
      }
    }
    const below = getRoomEnvelopeBounds(belowRoom, lowerRooms)
    const belowW = roundToGrid(below.maxX - below.minX)
    const belowD = roundToGrid(below.maxZ - below.minZ)
    if (bss.width === 'full') {
      minX = roundToGrid(fullMinX)
      maxX = roundToGrid(fullMaxX)
    } else {
      const w = bss.width ?? belowW
      const alignX: BssAlign =
        bss.align === 'east' || bss.align === 'center' || bss.align === 'west' ? bss.align : 'west'
      ;[minX, maxX] = alignHorizontalX(below.minX, below.maxX, w, alignX)
    }
    if (bss.depth === 'full') {
      minZ = roundToGrid(fullMinZ)
      maxZ = roundToGrid(fullMaxZ)
    } else {
      const d = bss.depth ?? belowD
      const alignZ: BssAlign =
        bss.align === 'north' || bss.align === 'center' || bss.align === 'south'
          ? bss.align
          : 'south'
      ;[minZ, maxZ] = alignVerticalZ(below.minZ, below.maxZ, d, alignZ)
    }
  } else if (bss.at !== undefined) {
    minX = roundToGrid(lotBounds.minX + bss.at.x)
    maxX = bss.width === 'full' ? roundToGrid(fullMaxX) : roundToGrid(minX + (bss.width as number))
    maxZ = roundToGrid(lotBounds.maxZ - bss.at.z)
    minZ = bss.depth === 'full' ? roundToGrid(fullMinZ) : roundToGrid(maxZ - (bss.depth as number))
  }

  const width = roundToGrid(maxX - minX)
  const depth = roundToGrid(maxZ - minZ)
  if (width < ROOM_MIN_SIZE_M || depth < ROOM_MIN_SIZE_M) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `Resolved room size (${formatNumber(width)} x ${formatNumber(depth)} m) is smaller than the minimum ${formatNumber(ROOM_MIN_SIZE_M)} m.`,
        'Reduce gap or adjust placement/dimensions so both width and depth are at least 0.6 m.',
      ),
    }
  }

  const area = Number((width * depth).toFixed(2))
  return {
    ok: true,
    resolved: {
      rect: { minX, maxX, minZ, maxZ },
      width,
      depth,
      area,
      appliedAlign,
      appliedGap,
    },
  }
}

/**
 * Build a fallback `bss` object from a room's actual scene polygon and lot origin.
 */
export function synthesizeFallbackBss(
  zone: ZoneNode,
  lotBounds: LotBounds,
  roomsById: ReadonlyMap<string, ZoneNode>,
): BssObject {
  const bounds = polygonBounds(zone.polygon)
  const width = roundToGrid(bounds.maxX - bounds.minX)
  const depth = roundToGrid(bounds.maxZ - bounds.minZ)
  const atX = roundToGrid(bounds.minX - lotBounds.minX)
  const atZ = roundToGrid(lotBounds.maxZ - bounds.maxZ)

  const bss: BssObject = {
    width,
    depth,
    at: { x: atX, z: atZ },
  }
  if (zone.hasCeiling === false && zone.floor?.support !== 'open') {
    bss.outdoor = true
  }
  const rawBss = zone.metadata?.bss
  if (isPlainObject(rawBss) && Array.isArray(rawBss.open_sides)) {
    const deduped: BssDirection[] = []
    const seen = new Set<string>()
    for (const entry of rawBss.open_sides) {
      if (typeof entry !== 'string') continue
      const parsed = BssDirectionSchema.safeParse(entry.trim().toLowerCase())
      if (parsed.success && !seen.has(parsed.data)) {
        seen.add(parsed.data)
        deduped.push(parsed.data)
      }
    }
    if (deduped.length > 0) {
      bss.open_sides = deduped
    }
  }
  if (isPlainObject(rawBss) && Array.isArray(rawBss.open_to)) {
    const dedupedOpenTo: string[] = []
    const seenOpenTo = new Set<string>()
    for (const entry of rawBss.open_to) {
      if (typeof entry !== 'string') continue
      const trimmed = entry.trim()
      if (!trimmed) continue
      const key = normalizeName(trimmed)
      if (!seenOpenTo.has(key)) {
        seenOpenTo.add(key)
        dedupedOpenTo.push(trimmed)
      }
    }
    if (dedupedOpenTo.length > 0) {
      bss.open_to = dedupedOpenTo
    }
  }
  if (zone.floor?.support === 'open') {
    bss.mezzanine = true
    const host = zone.hostZoneId ? roomsById.get(zone.hostZoneId) : undefined
    if (host) {
      bss.host_room = host.name
    }
  }
  return bss
}

/**
 * Update any room `metadata.bss` references to `oldName` when that room is renamed to `newName`.
 */
export function syncRenamedRoomInBss(
  operations: SceneOperations,
  oldName: string,
  newName: string,
): number {
  const oldKey = normalizeName(oldName)
  if (oldKey === normalizeName(newName)) return 0
  let updatedCount = 0
  const zones = operations.findNodes({ type: 'zone' }) as ZoneNode[]
  for (const zone of zones) {
    const rawBss = zone.metadata?.bss
    if (!isPlainObject(rawBss)) continue
    let changed = false
    const nextBss: Record<string, unknown> = { ...rawBss }
    for (const key of ROOM_REF_KEYS) {
      const val = nextBss[key]
      if (typeof val === 'string' && normalizeName(val) === oldKey) {
        nextBss[key] = newName
        changed = true
      }
    }
    if (Array.isArray(nextBss.open_to)) {
      const updatedOpenTo = nextBss.open_to.map((entry) => {
        if (typeof entry === 'string' && normalizeName(entry) === oldKey) {
          changed = true
          return newName
        }
        return entry
      })
      if (changed) {
        nextBss.open_to = updatedOpenTo
      }
    }
    if (changed) {
      operations.updateNode(zone.id, {
        metadata: { ...zone.metadata, bss: nextBss },
      })
      updatedCount++
    }
  }
  return updatedCount
}
