import {
  DoorNode,
  type WallNode,
  type WindowNode,
  WindowType,
  type ZoneNode,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
import {
  DEFAULT_DOOR_HEIGHT_M,
  DEFAULT_DOOR_WIDTH_M,
  DEFAULT_EDGE_ALIGN_OFFSET_M,
  DEFAULT_WINDOW_HEIGHT_M,
  DEFAULT_WINDOW_SILL_M,
  DEFAULT_WINDOW_WIDTH_M,
  formatNumber,
  LOT_MAX_M,
  OPENING_MIN_SIZE_M,
  roundToGrid,
} from '../../helpers/units'
import { isPlainObject, polygonBounds } from '../rooms/bss'
import { extractRoomPolygonEdges } from '../rooms/helpers'

export const OpeningKindSchema = z.enum(['door', 'window'])
export type OpeningKind = z.infer<typeof OpeningKindSchema>

export const DoorTypeSchema = DoorNode.shape.doorType.unwrap()
export type DoorType = DoorNode['doorType']

export const WindowTypeSchema = WindowType
export type { WindowType }

export const OpeningSideSchema = z.enum(['north', 'south', 'east', 'west'])
export type OpeningSide = z.infer<typeof OpeningSideSchema>

export const OpeningAlignSchema = z.enum(['center', 'north', 'south', 'east', 'west'])
export type OpeningAlign = z.infer<typeof OpeningAlignSchema>

export const OpeningModeSchema = z.enum(['door', 'opening'])
export type OpeningMode = z.infer<typeof OpeningModeSchema>

export const OpeningSwingSchema = z.enum(['inward', 'outward'])
export type OpeningSwing = z.infer<typeof OpeningSwingSchema>

export const OpeningHingeSchema = z.enum(['left', 'right'])
export type OpeningHinge = z.infer<typeof OpeningHingeSchema>

export type OpeningBssObject = {
  on: string
  width: number
  height: number
  sill?: number
  type: DoorType | WindowType
  align: OpeningAlign
  offset?: number
  opening_kind?: OpeningMode
  swing?: OpeningSwing
  hinge?: OpeningHinge
}

/**
 * MCP input schema for opening `bss` exposing all valid keys for client discovery,
 * while passing unknown keys and forbidden direction words through so handlers return
 * structured 3-part `{ code, message, fix }` errors.
 */
export const OpeningBssInputSchema = z
  .object({
    on: z
      .string()
      .optional()
      .describe(
        'Required target room wall edge as "<room> / <side>" where side is north, south, east, or west (e.g. "Living Room / south").',
      ),
    align: z
      .string()
      .optional()
      .describe(
        'Alignment along the wall edge: "center" (default), "west", "east", "north", or "south".',
      ),
    offset: z
      .number()
      .optional()
      .describe(
        'Offset in meters (rounded to 0.05 m). Defaults to 0 for center alignment or 0.2 when aligned to a wall end.',
      ),
    width: z
      .number()
      .optional()
      .describe(
        'Opening width in meters (>= 0.3, rounded to 0.05). Defaults to 0.9 (door) or 1.2 (window).',
      ),
    height: z
      .number()
      .optional()
      .describe(
        'Opening height in meters (>= 0.3, rounded to 0.05). Defaults to 2.2 (door) or 1.4 (window).',
      ),
    sill: z
      .number()
      .optional()
      .describe('Window only: sill height above the floor in meters (>= 0). Defaults to 0.9.'),
    type: z
      .string()
      .optional()
      .describe(
        'DoorType (e.g. "hinged", "double", "french", "sliding", "garage-rollup") or WindowType (e.g. "fixed", "sliding", "casement", "awning").',
      ),
    opening_kind: z
      .string()
      .optional()
      .describe('Door only: "door" (with leaf, default) or "opening" (frameless passage).'),
    swing: z
      .string()
      .optional()
      .describe('Door only: swing direction "inward" (default) or "outward".'),
    hinge: z.string().optional().describe('Door only: hinge side "left" (default) or "right".'),
  })
  .passthrough()

const VALID_OPENING_BSS_KEYS = new Set<string>([
  'on',
  'align',
  'offset',
  'width',
  'height',
  'sill',
  'type',
  'opening_kind',
  'swing',
  'hinge',
])

const DOOR_ONLY_KEYS = new Set<string>(['opening_kind', 'swing', 'hinge'])

const FORBIDDEN_DIRECTION_RE = /(?:^|[^a-z])(left|right|front|back)(?:[^a-z]|$)/i

function invalidDirectionError(term: string): ToolErrorResult {
  return toolError(
    'invalid_direction',
    `Direction "${term}" is not allowed.`,
    'Use only cardinal directions: north, south, east, west (e.g. on: "Living Room / south", align: "west").',
  )
}

export function parseOpeningOnString(
  rawOn: string,
): { ok: true; room: string; side: OpeningSide } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawOn.trim()
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Invalid "on" target "${rawOn}".`,
        'Use the format "<room> / <side>" with north, south, east, or west (e.g. "Living Room / south").',
      ),
    }
  }
  const room = trimmed.slice(0, slashIdx).trim()
  const rawSide = trimmed.slice(slashIdx + 1).trim()
  if (!room || !rawSide) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Invalid "on" target "${rawOn}".`,
        'Use the format "<room> / <side>" (e.g. "Living Room / south").',
      ),
    }
  }
  if (FORBIDDEN_DIRECTION_RE.test(rawSide)) {
    return { ok: false, error: invalidDirectionError(rawSide) }
  }
  const parsedSide = OpeningSideSchema.safeParse(rawSide.toLowerCase())
  if (!parsedSide.success) {
    return {
      ok: false,
      error: toolError(
        'invalid_direction',
        `Invalid wall side "${rawSide}" in "on".`,
        'Use only cardinal directions: north, south, east, west.',
      ),
    }
  }
  return { ok: true, room, side: parsedSide.data }
}

export type ValidatedOpeningBss = {
  bss: OpeningBssObject
  roomName: string
  side: OpeningSide
  defaultsUsed: string[]
}

export function validateAndNormalizeOpeningBss(
  rawInput: unknown,
  kind: OpeningKind,
): { ok: true; value: ValidatedOpeningBss } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss must be a JSON object.',
        'Pass a bss object with at least "on" (e.g. {"on":"Living Room / south"}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (!VALID_OPENING_BSS_KEYS.has(key)) {
      if (FORBIDDEN_DIRECTION_RE.test(key)) {
        return { ok: false, error: invalidDirectionError(key) }
      }
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid bss keys: ${[...VALID_OPENING_BSS_KEYS].join(', ')}.`,
        ),
      }
    }
    if (rawInput[key] === undefined) continue
    if (kind === 'door' && key === 'sill') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          '"sill" only applies to windows, not doors.',
          'Remove "sill" from bss when creating or updating a door.',
        ),
      }
    }
    if (kind === 'window' && DOOR_ONLY_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"${key}" only applies to doors, not windows.`,
          `Remove "${key}" from bss when creating or updating a window.`,
        ),
      }
    }
  }

  if (typeof rawInput.on !== 'string' || rawInput.on.trim().length === 0) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss is missing required "on" wall target.',
        'Include on: "<room> / <side>" (e.g. "Living Room / south").',
      ),
    }
  }
  const parsedOn = parseOpeningOnString(rawInput.on)
  if (!parsedOn.ok) return parsedOn
  const { room: roomName, side } = parsedOn

  const defaultsUsed: string[] = []

  // width
  const defaultWidth = kind === 'door' ? DEFAULT_DOOR_WIDTH_M : DEFAULT_WINDOW_WIDTH_M
  let width = defaultWidth
  if (rawInput.width === undefined) {
    defaultsUsed.push(`width = ${formatNumber(defaultWidth)} m`)
  } else if (
    typeof rawInput.width !== 'number' ||
    !Number.isFinite(rawInput.width) ||
    rawInput.width < OPENING_MIN_SIZE_M ||
    rawInput.width > LOT_MAX_M
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `Opening width (${String(rawInput.width)} m) must be at least ${formatNumber(OPENING_MIN_SIZE_M)} m.`,
        `Pass width >= ${formatNumber(OPENING_MIN_SIZE_M)} m (rounded to 0.05 m).`,
      ),
    }
  } else {
    width = roundToGrid(rawInput.width)
  }

  // height
  const defaultHeight = kind === 'door' ? DEFAULT_DOOR_HEIGHT_M : DEFAULT_WINDOW_HEIGHT_M
  let height = defaultHeight
  if (rawInput.height === undefined) {
    defaultsUsed.push(`height = ${formatNumber(defaultHeight)} m`)
  } else if (
    typeof rawInput.height !== 'number' ||
    !Number.isFinite(rawInput.height) ||
    rawInput.height < OPENING_MIN_SIZE_M ||
    rawInput.height > LOT_MAX_M
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `Opening height (${String(rawInput.height)} m) must be at least ${formatNumber(OPENING_MIN_SIZE_M)} m.`,
        `Pass height >= ${formatNumber(OPENING_MIN_SIZE_M)} m (rounded to 0.05 m).`,
      ),
    }
  } else {
    height = roundToGrid(rawInput.height)
  }

  // sill (window only)
  let sill: number | undefined
  if (kind === 'window') {
    if (rawInput.sill === undefined) {
      sill = DEFAULT_WINDOW_SILL_M
      defaultsUsed.push(`sill = ${formatNumber(DEFAULT_WINDOW_SILL_M)} m`)
    } else if (
      typeof rawInput.sill !== 'number' ||
      !Number.isFinite(rawInput.sill) ||
      rawInput.sill < 0 ||
      rawInput.sill > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Window sill height (${String(rawInput.sill)} m) must be >= 0 m.`,
          'Pass sill >= 0 m (e.g. 0.9 or 0).',
        ),
      }
    } else {
      sill = roundToGrid(rawInput.sill)
    }
  }

  // type
  let resolvedType: DoorType | WindowType
  if (rawInput.type === undefined) {
    resolvedType = kind === 'door' ? 'hinged' : 'fixed'
    defaultsUsed.push(`type = ${resolvedType}`)
  } else {
    if (typeof rawInput.type !== 'string') {
      const validList = (kind === 'door' ? DoorTypeSchema.options : WindowTypeSchema.options).join(
        ', ',
      )
      return {
        ok: false,
        error: toolError(
          'invalid_type',
          `Invalid ${kind} type "${String(rawInput.type)}".`,
          `Use one of: ${validList}.`,
        ),
      }
    }
    const candidate = rawInput.type.trim().toLowerCase()
    if (kind === 'door') {
      const parsedType = DoorTypeSchema.safeParse(candidate)
      if (!parsedType.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_type',
            `Unknown door type "${rawInput.type}".`,
            `Use one of: ${DoorTypeSchema.options.join(', ')}.`,
          ),
        }
      }
      resolvedType = parsedType.data
    } else {
      const parsedType = WindowTypeSchema.safeParse(candidate)
      if (!parsedType.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_type',
            `Unknown window type "${rawInput.type}".`,
            `Use one of: ${WindowTypeSchema.options.join(', ')}.`,
          ),
        }
      }
      resolvedType = parsedType.data
    }
  }

  // align
  let align: OpeningAlign = 'center'
  if (rawInput.align === undefined) {
    defaultsUsed.push('align = center')
  } else {
    if (typeof rawInput.align !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${String(rawInput.align)}".`,
          'Use "center", "north", "south", "east", or "west".',
        ),
      }
    }
    const rawAlign = rawInput.align.trim()
    if (FORBIDDEN_DIRECTION_RE.test(rawAlign)) {
      return { ok: false, error: invalidDirectionError(rawAlign) }
    }
    const parsedAlign = OpeningAlignSchema.safeParse(rawAlign.toLowerCase())
    if (!parsedAlign.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${rawInput.align}".`,
          'Use "center", "north", "south", "east", or "west".',
        ),
      }
    }
    align = parsedAlign.data
  }

  // Axis compatibility for align vs wall side
  const isHorizontalWall = side === 'north' || side === 'south'
  if (isHorizontalWall && (align === 'north' || align === 'south')) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `align "${align}" cannot be used on a ${side} wall edge.`,
        `Use align "west", "east", or "center" on a ${side} wall.`,
      ),
    }
  }
  if (!isHorizontalWall && (align === 'east' || align === 'west')) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `align "${align}" cannot be used on an ${side} wall edge.`,
        `Use align "north", "south", or "center" on an ${side} wall.`,
      ),
    }
  }

  // offset
  let offset: number | undefined
  if (rawInput.offset !== undefined) {
    if (typeof rawInput.offset !== 'number' || !Number.isFinite(rawInput.offset)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Invalid offset "${String(rawInput.offset)}".`,
          'Pass offset as a finite number in meters.',
        ),
      }
    }
    if (align !== 'center' && rawInput.offset < 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `offset (${rawInput.offset} m) cannot be negative when align is "${align}".`,
          'Use a non-negative offset >= 0, or use align: "center" for signed offsets.',
        ),
      }
    }
    const roundedOffset = roundToGrid(rawInput.offset)
    if (align !== 'center' || roundedOffset !== 0) {
      offset = roundedOffset
    }
  } else if (align !== 'center') {
    offset = DEFAULT_EDGE_ALIGN_OFFSET_M
    defaultsUsed.push(`offset = ${formatNumber(DEFAULT_EDGE_ALIGN_OFFSET_M)} m`)
  }

  // Door-only attributes
  let openingKind: OpeningMode | undefined
  if (rawInput.opening_kind !== undefined) {
    if (typeof rawInput.opening_kind !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid opening_kind "${String(rawInput.opening_kind)}".`,
          'Use "door" or "opening".',
        ),
      }
    }
    const parsed = OpeningModeSchema.safeParse(rawInput.opening_kind.trim().toLowerCase())
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid opening_kind "${rawInput.opening_kind}".`,
          'Use "door" or "opening".',
        ),
      }
    }
    openingKind = parsed.data
  }

  let swing: OpeningSwing | undefined
  if (rawInput.swing !== undefined) {
    if (typeof rawInput.swing !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid swing "${String(rawInput.swing)}".`,
          'Use "inward" or "outward".',
        ),
      }
    }
    const parsed = OpeningSwingSchema.safeParse(rawInput.swing.trim().toLowerCase())
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid swing "${rawInput.swing}".`,
          'Use "inward" or "outward".',
        ),
      }
    }
    swing = parsed.data
  }

  let hinge: OpeningHinge | undefined
  if (rawInput.hinge !== undefined) {
    if (typeof rawInput.hinge !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid hinge "${String(rawInput.hinge)}".`,
          'Use "left" or "right".',
        ),
      }
    }
    const parsed = OpeningHingeSchema.safeParse(rawInput.hinge.trim().toLowerCase())
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid hinge "${rawInput.hinge}".`,
          'Use "left" or "right".',
        ),
      }
    }
    hinge = parsed.data
  }

  const bss: OpeningBssObject = {
    on: `${roomName} / ${side}`,
    width,
    height,
    ...(sill !== undefined ? { sill } : {}),
    type: resolvedType,
    align,
    ...(offset !== undefined ? { offset } : {}),
    ...(openingKind !== undefined ? { opening_kind: openingKind } : {}),
    ...(swing !== undefined ? { swing } : {}),
    ...(hinge !== undefined ? { hinge } : {}),
  }

  return {
    ok: true,
    value: {
      bss,
      roomName,
      side,
      defaultsUsed,
    },
  }
}

export function roomEdgeSpan(
  zone: ZoneNode,
  side: OpeningSide,
  align?: OpeningAlign,
): { axis: 'H' | 'V'; coord: number; min: number; max: number } {
  const edges = extractRoomPolygonEdges(zone, { includeHoles: false }).filter(
    (e) => e.side === side,
  )
  if (edges.length > 0) {
    const targetCoord =
      side === 'north' || side === 'west'
        ? Math.min(...edges.map((e) => e.coord))
        : Math.max(...edges.map((e) => e.coord))
    const outermost = edges.filter((e) => Math.abs(e.coord - targetCoord) <= 1e-2)
    const pool = outermost.length > 0 ? outermost : edges
    let chosen = pool[0]!
    if (pool.length > 1) {
      if (align === 'west' || align === 'north') {
        chosen = [...pool].sort((a, b) => a.min - b.min)[0]!
      } else if (align === 'east' || align === 'south') {
        chosen = [...pool].sort((a, b) => b.max - a.max)[0]!
      } else {
        chosen = [...pool].sort((a, b) => b.max - b.min - (a.max - a.min) || a.min - b.min)[0]!
      }
    }
    return { axis: chosen.axis, coord: chosen.coord, min: chosen.min, max: chosen.max }
  }

  const b = polygonBounds(zone.polygon)
  switch (side) {
    case 'north':
      return { axis: 'H', coord: b.minZ, min: b.minX, max: b.maxX }
    case 'south':
      return { axis: 'H', coord: b.maxZ, min: b.minX, max: b.maxX }
    case 'west':
      return { axis: 'V', coord: b.minX, min: b.minZ, max: b.maxZ }
    case 'east':
      return { axis: 'V', coord: b.maxX, min: b.minZ, max: b.maxZ }
  }
}

/**
 * Compute world center coordinate along the edge axis (`x` for north/south, `z` for east/west).
 */
export function computeOpeningTargetCoord(
  edgeMin: number,
  edgeMax: number,
  width: number,
  align: OpeningAlign,
  offset: number | undefined,
): number {
  if (align === 'center') {
    return Number(((edgeMin + edgeMax) / 2 + (offset ?? 0)).toFixed(6))
  }
  const appliedOffset = offset ?? DEFAULT_EDGE_ALIGN_OFFSET_M
  if (align === 'west' || align === 'north') {
    return Number((edgeMin + appliedOffset + width / 2).toFixed(6))
  }
  return Number((edgeMax - appliedOffset - width / 2).toFixed(6))
}

export function formatOpeningAlignmentSummary(bss: OpeningBssObject): string {
  if (bss.align === 'center') {
    if (bss.offset !== undefined && Math.abs(bss.offset) > 1e-4) {
      return `centered (offset ${formatNumber(bss.offset)} m)`
    }
    return 'centered'
  }
  const off = bss.offset ?? DEFAULT_EDGE_ALIGN_OFFSET_M
  return `aligned ${bss.align} (offset ${formatNumber(off)} m)`
}

export function formatOpeningTypeLabel(kind: OpeningKind, bss: OpeningBssObject): string {
  if (kind === 'door' && bss.opening_kind === 'opening') {
    return bss.type === 'hinged' ? 'opening' : `${bss.type}, opening`
  }
  return bss.type
}

function getOpeningWorldCoordOnWall(
  opening: Pick<DoorNode, 'position'> | { position: [number, number, number] },
  wall: WallNode,
  axis: 'H' | 'V',
): number {
  const wallLen = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
  const fraction = wallLen > 1e-6 ? opening.position[0] / wallLen : 0.5
  return axis === 'H'
    ? wall.start[0] + (wall.end[0] - wall.start[0]) * fraction
    : wall.start[1] + (wall.end[1] - wall.start[1]) * fraction
}

export function inferRoomAndSideForWallOpening(
  opening: { name?: string; position: [number, number, number] },
  wall: WallNode,
  floorRooms: readonly ZoneNode[],
): { room: ZoneNode; side: OpeningSide } | null {
  const wallIsH = Math.abs(wall.start[1] - wall.end[1]) <= 1e-2
  const wallIsV = Math.abs(wall.start[0] - wall.end[0]) <= 1e-2
  if (!wallIsH && !wallIsV) return null
  const axis: 'H' | 'V' = wallIsH ? 'H' : 'V'
  const wallCoord =
    axis === 'H' ? (wall.start[1] + wall.end[1]) / 2 : (wall.start[0] + wall.end[0]) / 2
  const openingCoord = getOpeningWorldCoordOnWall(opening, wall, axis)

  const candidates: Array<{ room: ZoneNode; side: OpeningSide; exactPoint: boolean }> = []
  const sides: readonly OpeningSide[] = axis === 'H' ? ['north', 'south'] : ['west', 'east']

  for (const room of floorRooms) {
    if (room.polygon.length < 3) continue
    const polyEdges = extractRoomPolygonEdges(room, { includeHoles: true })
    for (const edge of polyEdges) {
      if (!sides.includes(edge.side)) continue
      if (Math.abs(edge.coord - wallCoord) > 0.02) continue
      const wMin = Math.min(wall.start[axis === 'H' ? 0 : 1], wall.end[axis === 'H' ? 0 : 1])
      const wMax = Math.max(wall.start[axis === 'H' ? 0 : 1], wall.end[axis === 'H' ? 0 : 1])
      const overlapsWall = wMax > edge.min + 1e-2 && wMin < edge.max - 1e-2
      if (!overlapsWall) continue
      const exactPoint = openingCoord >= edge.min - 0.02 && openingCoord <= edge.max + 0.02
      candidates.push({ room, side: edge.side, exactPoint })
    }
  }

  if (candidates.length === 0) return null

  // Prefer matching the room & side encoded in the opening's name if valid
  if (opening.name) {
    const nameMatch = /^(.*?)\s*\/\s*(north|south|east|west)\s+(?:door|window)\s+\d+$/i.exec(
      opening.name.trim(),
    )
    if (nameMatch) {
      const nameRoomKey = normalizeName(nameMatch[1]!)
      const nameSide = nameMatch[2]!.toLowerCase() as OpeningSide
      const named = candidates.find(
        (c) => normalizeName(c.room.name) === nameRoomKey && c.side === nameSide,
      )
      if (named) return { room: named.room, side: named.side }
    }
  }

  const exact = candidates.find((c) => c.exactPoint)
  const chosen = exact ?? candidates[0]!
  return { room: chosen.room, side: chosen.side }
}

/**
 * Reconcile an opening's stored `metadata.bss` with its actual 3D geometry on the host wall.
 * Falls back to reverse-deriving `bss` from actual scene geometry if missing, stale, or drifted.
 */
export function reconcileOpeningBss(
  opening: DoorNode | WindowNode,
  wall: WallNode,
  floorRooms: readonly ZoneNode[],
): OpeningBssObject {
  const kind: OpeningKind = opening.type
  const actualWidth = roundToGrid(opening.width)
  const actualHeight = roundToGrid(opening.height)
  const actualSill =
    kind === 'window'
      ? roundToGrid(Math.max(0, opening.position[1] - opening.height / 2))
      : undefined
  const actualType = opening.type === 'door' ? opening.doorType : opening.windowType

  const rawBss = opening.metadata?.bss
  const parsed = isPlainObject(rawBss) ? validateAndNormalizeOpeningBss(rawBss, kind) : null

  let chosenRoom: ZoneNode | undefined
  let chosenSide: OpeningSide | undefined

  if (parsed?.ok) {
    const refKey = normalizeName(parsed.value.roomName)
    const matchedRoom = floorRooms.find((r) => normalizeName(r.name) === refKey)
    if (matchedRoom) {
      const edge = roomEdgeSpan(matchedRoom, parsed.value.side, parsed.value.bss.align)
      const wallAxis = Math.abs(wall.start[1] - wall.end[1]) <= 1e-2 ? 'H' : 'V'
      const wallCoord =
        wallAxis === 'H' ? (wall.start[1] + wall.end[1]) / 2 : (wall.start[0] + wall.end[0]) / 2
      const wMin = Math.min(
        wall.start[wallAxis === 'H' ? 0 : 1],
        wall.end[wallAxis === 'H' ? 0 : 1],
      )
      const wMax = Math.max(
        wall.start[wallAxis === 'H' ? 0 : 1],
        wall.end[wallAxis === 'H' ? 0 : 1],
      )
      if (
        edge.axis === wallAxis &&
        Math.abs(edge.coord - wallCoord) <= 0.02 &&
        wMax > edge.min + 1e-2 &&
        wMin < edge.max - 1e-2
      ) {
        chosenRoom = matchedRoom
        chosenSide = parsed.value.side
      }
    }
  }

  if (!chosenRoom || !chosenSide) {
    const inferred = inferRoomAndSideForWallOpening(opening, wall, floorRooms)
    if (inferred) {
      chosenRoom = inferred.room
      chosenSide = inferred.side
    }
  }

  const wallIsH = Math.abs(wall.start[1] - wall.end[1]) <= 1e-2
  const axis: 'H' | 'V' = wallIsH ? 'H' : 'V'
  const actualCoord = getOpeningWorldCoordOnWall(opening, wall, axis)

  if (parsed?.ok && chosenRoom && chosenSide) {
    const bss = parsed.value.bss
    const edge = roomEdgeSpan(chosenRoom, chosenSide, bss.align)
    const expectedCoord = computeOpeningTargetCoord(
      edge.min,
      edge.max,
      bss.width,
      bss.align,
      bss.offset,
    )
    const dimsMatch =
      Math.abs(actualWidth - bss.width) <= 0.02 &&
      Math.abs(actualHeight - bss.height) <= 0.02 &&
      (kind === 'door' || Math.abs((actualSill ?? 0) - (bss.sill ?? DEFAULT_WINDOW_SILL_M)) <= 0.02)
    const typeMatches = actualType === bss.type
    const doorDetailsMatch =
      opening.type !== 'door' ||
      ((bss.opening_kind === undefined || opening.openingKind === bss.opening_kind) &&
        (bss.swing === undefined || opening.swingDirection === bss.swing) &&
        (bss.hinge === undefined || opening.hingesSide === bss.hinge))
    const posMatches = Math.abs(actualCoord - expectedCoord) <= 0.02

    if (dimsMatch && typeMatches && doorDetailsMatch && posMatches) {
      return {
        ...bss,
        on: `${chosenRoom.name} / ${chosenSide}`,
      }
    }
  }

  // Fallback / drifted: derive actual align + offset relative to room edge (or wall)
  let onLabel: string
  let edgeMin: number
  let edgeMax: number
  let sideForAlign: OpeningSide

  if (chosenRoom && chosenSide) {
    onLabel = `${chosenRoom.name} / ${chosenSide}`
    const edge = roomEdgeSpan(chosenRoom, chosenSide)
    edgeMin = edge.min
    edgeMax = edge.max
    sideForAlign = chosenSide
  } else {
    sideForAlign = axis === 'H' ? 'south' : 'west'
    onLabel = parsed?.ok
      ? `${parsed.value.roomName} / ${parsed.value.side}`
      : `Wall / ${sideForAlign}`
    edgeMin = Math.min(wall.start[axis === 'H' ? 0 : 1], wall.end[axis === 'H' ? 0 : 1])
    edgeMax = Math.max(wall.start[axis === 'H' ? 0 : 1], wall.end[axis === 'H' ? 0 : 1])
  }

  const edgeCenter = (edgeMin + edgeMax) / 2
  const centerDelta = roundToGrid(actualCoord - edgeCenter)
  const startGap = roundToGrid(actualCoord - actualWidth / 2 - edgeMin)
  const endGap = roundToGrid(edgeMax - (actualCoord + actualWidth / 2))

  let align: OpeningAlign = 'center'
  let offset: number | undefined
  if (Math.abs(centerDelta) <= 0.02) {
    align = 'center'
  } else if (Math.abs(startGap - DEFAULT_EDGE_ALIGN_OFFSET_M) <= 0.02) {
    align = sideForAlign === 'north' || sideForAlign === 'south' ? 'west' : 'north'
    offset = DEFAULT_EDGE_ALIGN_OFFSET_M
  } else if (Math.abs(endGap - DEFAULT_EDGE_ALIGN_OFFSET_M) <= 0.02) {
    align = sideForAlign === 'north' || sideForAlign === 'south' ? 'east' : 'south'
    offset = DEFAULT_EDGE_ALIGN_OFFSET_M
  } else {
    align = 'center'
    offset = centerDelta
  }

  const rawDoorMeta = isPlainObject(rawBss) ? rawBss : undefined
  const doorExtras: Partial<OpeningBssObject> =
    opening.type === 'door'
      ? {
          ...(opening.openingKind !== 'door' || rawDoorMeta?.opening_kind !== undefined
            ? { opening_kind: opening.openingKind }
            : {}),
          ...(opening.swingDirection !== 'inward' || rawDoorMeta?.swing !== undefined
            ? { swing: opening.swingDirection }
            : {}),
          ...(opening.hingesSide !== 'left' || rawDoorMeta?.hinge !== undefined
            ? { hinge: opening.hingesSide }
            : {}),
        }
      : {}

  return {
    on: onLabel,
    width: actualWidth,
    height: actualHeight,
    ...(actualSill !== undefined ? { sill: actualSill } : {}),
    type: actualType,
    align,
    ...(offset !== undefined && offset !== 0 ? { offset } : {}),
    ...doorExtras,
  }
}
