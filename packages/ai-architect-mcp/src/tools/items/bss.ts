import { containsPoint } from '@pascal-app/core'
import {
  type CatalogAsset,
  itemNodePlanAabb,
  type PlanAabb,
} from '@pascal-app/core/agent-operations'
import {
  type AnyNode,
  type CeilingNode,
  type FloorOpeningNode,
  getScaledDimensions,
  type ItemNode,
  isLowProfileItemSurface,
  type LevelNode,
  type SeparatorNode,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import {
  DEFAULT_EDGE_ALIGN_OFFSET_M,
  DEFAULT_INTERIOR_WALL_THICKNESS_M,
  formatNumber,
  roundToGrid,
} from '../../helpers/units'
import { getStairBounds, isLightWellNode, normalizeCornerAlign } from '../cross-floor/placement'
import { getFloorLabel } from '../floors/helpers'
import { type OpeningAlign, type OpeningSide, roomEdgeSpan } from '../openings/bss'
import { isPlainObject, type LotBounds, polygonBounds, type Rect2D } from '../rooms/bss'

export const ITEM_FACINGS = ['north', 'south', 'east', 'west'] as const
export type ItemFacing = (typeof ITEM_FACINGS)[number]

export const ITEM_ALIGNS = [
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
export type ItemAlign = (typeof ITEM_ALIGNS)[number]

export const ITEM_FROM_EDGES = [
  'lot north edge',
  'lot south edge',
  'lot east edge',
  'lot west edge',
] as const
export type ItemFromEdge = (typeof ITEM_FROM_EDGES)[number]

export const ITEM_ANCHOR_KEYS = [
  'in',
  'against',
  'on',
  'north_of',
  'south_of',
  'east_of',
  'west_of',
  'from',
  'at',
] as const
export type ItemAnchorKey = (typeof ITEM_ANCHOR_KEYS)[number]

export const ITEM_REF_KEYS = ['in', 'on', 'north_of', 'south_of', 'east_of', 'west_of'] as const

const VALID_ITEM_BSS_KEYS = new Set<string>([
  'in',
  'against',
  'on',
  'north_of',
  'south_of',
  'east_of',
  'west_of',
  'from',
  'at',
  'align',
  'offset',
  'gap',
  'facing',
  'elevation',
])

const FORBIDDEN_DIRECTION_RE = /\b(left|right|front|back)\b|^(left|right|front|back)_of$/i

const WALL_ITEM_DEFAULT_ELEVATION_M: Record<string, number> = {
  'air-conditioning': 2.2,
  picture: 1.5,
  'round-mirror': 1.5,
  thermostat: 1.5,
  'alarm-keypad': 1.5,
  'electric-panel': 1.5,
  'exit-sign': 1.5,
  shelf: 1.2,
  'kitchen-shelf': 1.2,
  hood: 1.6,
  'toilet-paper': 0.6,
  'power-outlet-moa09g0o': 0.3,
  'ev-wall-charger': 1.0,
}

const DEFAULT_WALL_ITEM_ELEVATION_FALLBACK_M = 1.5

export function defaultWallItemElevation(assetId: string): number {
  return WALL_ITEM_DEFAULT_ELEVATION_M[assetId] ?? DEFAULT_WALL_ITEM_ELEVATION_FALLBACK_M
}

export type ItemBssObject = {
  in?: string
  against?: string
  on?: string
  north_of?: string
  south_of?: string
  east_of?: string
  west_of?: string
  from?: ItemFromEdge
  at?: { x: number; z: number }
  align?: ItemAlign
  offset?: number
  gap?: number
  facing?: ItemFacing
  elevation?: number
}

/**
 * MCP input schema for item `bss` exposing all valid keys for client discovery,
 * while passing unknown keys (e.g. `scale`) and forbidden direction words through
 * so handlers return structured 3-part `{ code, message, fix }` errors.
 */
export const ItemBssInputSchema = z
  .object({
    in: z
      .string()
      .optional()
      .describe('Place inside an existing room on the floor (e.g. "Living Room").'),
    against: z
      .string()
      .optional()
      .describe(
        'Place against a room wall as "<room> / <side>" or "<room> / <side> wall" (e.g. "Bedroom 1 / north wall"). Required for wall-attached items.',
      ),
    on: z
      .string()
      .optional()
      .describe(
        'Place on top of a floor-standing item that has a surface on the same floor (e.g. "TV Stand 1").',
      ),
    north_of: z
      .string()
      .optional()
      .describe('Place north of an existing room, item, stair, or light well on the same floor.'),
    south_of: z
      .string()
      .optional()
      .describe('Place south of an existing room, item, stair, or light well on the same floor.'),
    east_of: z
      .string()
      .optional()
      .describe('Place east of an existing room, item, stair, or light well on the same floor.'),
    west_of: z
      .string()
      .optional()
      .describe('Place west of an existing room, item, stair, or light well on the same floor.'),
    from: z
      .string()
      .optional()
      .describe(
        'Place relative to a lot edge: "lot north edge", "lot south edge", "lot east edge", or "lot west edge".',
      ),
    at: z
      .object({ x: z.number(), z: z.number() })
      .optional()
      .describe('Fallback absolute center coordinates in meters (rounded to 0.05 m).'),
    align: z
      .string()
      .optional()
      .describe(
        'Alignment: "center", "north", "south", "east", "west", or corner ("north-west", "north-east", "south-west", "south-east").',
      ),
    offset: z
      .number()
      .optional()
      .describe(
        'Offset along the wall when using "against" (m, rounded to 0.05). Defaults to 0 for center, 0.2 for side align.',
      ),
    gap: z
      .number()
      .optional()
      .describe('Clear gap in meters (>= 0, rounded to 0.05). Defaults to 0.'),
    facing: z
      .string()
      .optional()
      .describe(
        'Compass direction the front of the item faces ("north", "south", "east", "west"). Not allowed for wall-attached items.',
      ),
    elevation: z
      .number()
      .optional()
      .describe(
        'Bottom height above the floor in meters (>= 0, rounded to 0.05). Only allowed for wall-attached items.',
      ),
  })
  .passthrough()

function invalidDirectionError(term: string): ToolErrorResult {
  return toolError(
    'invalid_direction',
    `Direction "${term}" is not allowed.`,
    'Use only cardinal directions: north, south, east, west (e.g. against: "Bedroom 1 / north wall", facing: "south", align: "west").',
  )
}

export function facingToRotationDeg(facing: ItemFacing): number {
  switch (facing) {
    case 'south':
      return 0
    case 'east':
      return 90
    case 'north':
      return 180
    case 'west':
      return 270
  }
}

export function yawToFacing(yawRad: number): ItemFacing {
  const deg = (((Math.round((yawRad * 180) / Math.PI / 90) * 90) % 360) + 360) % 360
  switch (deg) {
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

export function oppositeSide(side: OpeningSide): ItemFacing {
  switch (side) {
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

export function isWallAttachedAsset(asset: Pick<CatalogAsset, 'attachTo'>): boolean {
  return asset.attachTo === 'wall' || asset.attachTo === 'wall-side'
}

export function isCeilingAttachedAsset(asset: Pick<CatalogAsset, 'attachTo'>): boolean {
  return asset.attachTo === 'ceiling'
}

export function parseItemAgainstString(
  rawAgainst: string,
): { ok: true; room: string; side: OpeningSide } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawAgainst.trim()
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Invalid "against" target "${rawAgainst}".`,
        'Use the wall format "<room> / <side>" or "<room> / <side> wall" (e.g. "Bedroom 1 / north wall").',
      ),
    }
  }
  const room = trimmed.slice(0, slashIdx).trim()
  const rawSidePart = trimmed.slice(slashIdx + 1).trim()
  if (FORBIDDEN_DIRECTION_RE.test(rawSidePart)) {
    return { ok: false, error: invalidDirectionError(rawSidePart) }
  }
  const match = /^(north|south|east|west)(?:\s+wall)?$/i.exec(rawSidePart)
  if (!room || !match) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Invalid "against" target "${rawAgainst}".`,
        'Use the wall format "<room> / <side>" or "<room> / <side> wall" with north, south, east, or west (e.g. "Bedroom 1 / north wall").',
      ),
    }
  }
  return {
    ok: true,
    room,
    side: match[1]!.toLowerCase() as OpeningSide,
  }
}

export type ValidatedItemBss = {
  bss: ItemBssObject
  anchorKind: ItemAnchorKey
  againstParsed?: { room: string; side: OpeningSide }
  defaultsUsed: string[]
}

export function validateAndNormalizeItemBss(
  rawInput: unknown,
  asset: CatalogAsset,
): { ok: true; value: ValidatedItemBss } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss must be a JSON object.',
        'Pass a bss object with one primary placement anchor (e.g. {"in":"Living Room"} or {"against":"Living Room / west wall"}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (!VALID_ITEM_BSS_KEYS.has(key)) {
      if (FORBIDDEN_DIRECTION_RE.test(key)) {
        return { ok: false, error: invalidDirectionError(key) }
      }
      if (key === 'scale') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            '"scale" is not supported in item bss; catalog items always use their catalog dimensions.',
            'Remove "scale" from bss and choose a different item with search_items if you need another size.',
          ),
        }
      }
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid bss keys: ${[...VALID_ITEM_BSS_KEYS].join(', ')}.`,
        ),
      }
    }
  }

  const presentAnchors = ITEM_ANCHOR_KEYS.filter((k) => rawInput[k] !== undefined)
  if (presentAnchors.length === 0) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        'bss is missing a primary placement anchor.',
        'Include exactly one of: in, against, on, north_of, south_of, east_of, west_of, from, or at.',
      ),
    }
  }
  if (presentAnchors.length > 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Conflicting placement anchors in bss: ${presentAnchors.join(', ')}.`,
        'Use only one primary placement anchor per item.',
      ),
    }
  }
  const anchorKind = presentAnchors[0]!

  const wallAttached = isWallAttachedAsset(asset)
  const ceilingAttached = isCeilingAttachedAsset(asset)

  if (wallAttached && anchorKind !== 'against') {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Wall-attached item "${asset.id}" must use "against" instead of "${anchorKind}".`,
        'Set against: "<room> / <side> wall" (e.g. "Bedroom 1 / north wall").',
      ),
    }
  }
  if (ceilingAttached && (anchorKind === 'on' || anchorKind === 'against')) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Ceiling-attached item "${asset.id}" cannot use "${anchorKind}".`,
        'Use in: "<room>" (or at: { x, z }) inside a room that has a ceiling.',
      ),
    }
  }
  if (!wallAttached && rawInput.elevation !== undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `"elevation" is only allowed for wall-attached items, not "${asset.id}".`,
        'Remove "elevation" from bss.',
      ),
    }
  }
  if (wallAttached && rawInput.facing !== undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `"facing" is not allowed for wall-attached item "${asset.id}" because wall items automatically face into the room.`,
        'Remove "facing" from bss.',
      ),
    }
  }
  if (rawInput.offset !== undefined && anchorKind !== 'against') {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        '"offset" is only allowed when using "against".',
        'Remove "offset" or use "against: \\"<room> / <side> wall\\"".',
      ),
    }
  }

  // Validate anchor value
  const normalized: ItemBssObject = {}
  let againstParsed: { room: string; side: OpeningSide } | undefined

  if (anchorKind === 'against') {
    if (typeof rawInput.against !== 'string' || rawInput.against.trim().length === 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"against" must be a non-empty wall name.',
          'Use "<room> / <side> wall" (e.g. "Bedroom 1 / north wall").',
        ),
      }
    }
    const parsed = parseItemAgainstString(rawInput.against)
    if (!parsed.ok) return parsed
    againstParsed = { room: parsed.room, side: parsed.side }
    normalized.against = `${parsed.room} / ${parsed.side} wall`
  } else if (anchorKind === 'from') {
    if (typeof rawInput.from !== 'string' || rawInput.from.trim().length === 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"from" must be a lot edge string.',
          'Use one of: "lot north edge", "lot south edge", "lot east edge", "lot west edge".',
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(rawInput.from)) {
      return { ok: false, error: invalidDirectionError(rawInput.from) }
    }
    const edge = rawInput.from.trim().toLowerCase()
    if (!ITEM_FROM_EDGES.includes(edge as ItemFromEdge)) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Invalid "from" edge "${rawInput.from}".`,
          'Use one of: "lot north edge", "lot south edge", "lot east edge", "lot west edge".',
        ),
      }
    }
    normalized.from = edge as ItemFromEdge
  } else if (anchorKind === 'at') {
    const rawAt = rawInput.at
    if (
      !isPlainObject(rawAt) ||
      typeof rawAt.x !== 'number' ||
      !Number.isFinite(rawAt.x) ||
      typeof rawAt.z !== 'number' ||
      !Number.isFinite(rawAt.z)
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"at" must be an object { x, z } with finite coordinates in meters.',
          'Pass at: { x: 0, z: 0 }.',
        ),
      }
    }
    normalized.at = { x: roundToGrid(rawAt.x), z: roundToGrid(rawAt.z) }
  } else {
    const val = rawInput[anchorKind]
    if (typeof val !== 'string' || val.trim().length === 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"${anchorKind}" must be a non-empty name.`,
          `Pass the name of an existing target for "${anchorKind}".`,
        ),
      }
    }
    normalized[anchorKind] = val.trim()
  }

  const defaultsUsed: string[] = []

  // Validate align
  let align: ItemAlign | undefined
  if (rawInput.align !== undefined) {
    if (typeof rawInput.align !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${String(rawInput.align)}".`,
          `Use one of: ${ITEM_ALIGNS.join(', ')}.`,
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(rawInput.align)) {
      return { ok: false, error: invalidDirectionError(rawInput.align) }
    }
    const cleanAlign = normalizeCornerAlign(rawInput.align)
    if (!ITEM_ALIGNS.includes(cleanAlign as ItemAlign)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid align "${rawInput.align}".`,
          `Use one of: ${ITEM_ALIGNS.join(', ')}.`,
        ),
      }
    }
    align = cleanAlign as ItemAlign

    if (anchorKind === 'at') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          '"align" cannot be combined with "at".',
          'Remove "align" when placing at explicit coordinates, or use "in", "against", "on", "<side>_of", or "from".',
        ),
      }
    }
    if (anchorKind === 'against' && againstParsed) {
      const isH = againstParsed.side === 'north' || againstParsed.side === 'south'
      if (isH && align !== 'center' && align !== 'west' && align !== 'east') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `align "${align}" is not along a ${againstParsed.side} wall.`,
            `Use align "center", "west", or "east" on a ${againstParsed.side} wall.`,
          ),
        }
      }
      if (!isH && align !== 'center' && align !== 'north' && align !== 'south') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `align "${align}" is not along an ${againstParsed.side} wall.`,
            `Use align "center", "north", or "south" on an ${againstParsed.side} wall.`,
          ),
        }
      }
    } else if (
      anchorKind === 'north_of' ||
      anchorKind === 'south_of' ||
      normalized.from === 'lot north edge' ||
      normalized.from === 'lot south edge'
    ) {
      if (align !== 'west' && align !== 'east' && align !== 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `align "${align}" is incompatible with north/south placement.`,
            'Use align "west", "east", or "center".',
          ),
        }
      }
    } else if (
      anchorKind === 'east_of' ||
      anchorKind === 'west_of' ||
      normalized.from === 'lot east edge' ||
      normalized.from === 'lot west edge'
    ) {
      if (align !== 'north' && align !== 'south' && align !== 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `align "${align}" is incompatible with east/west placement.`,
            'Use align "north", "south", or "center".',
          ),
        }
      }
    }
  } else if (anchorKind !== 'at') {
    if (
      anchorKind === 'north_of' ||
      anchorKind === 'south_of' ||
      normalized.from === 'lot north edge' ||
      normalized.from === 'lot south edge'
    ) {
      align = 'west'
    } else if (
      anchorKind === 'east_of' ||
      anchorKind === 'west_of' ||
      normalized.from === 'lot east edge' ||
      normalized.from === 'lot west edge'
    ) {
      align = 'north'
    } else {
      align = 'center'
    }
    defaultsUsed.push(`align = ${align}`)
  }

  if (align !== undefined) {
    normalized.align = align
  }

  // Validate offset (against only)
  if (anchorKind === 'against') {
    if (rawInput.offset !== undefined) {
      if (typeof rawInput.offset !== 'number' || !Number.isFinite(rawInput.offset)) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid offset "${String(rawInput.offset)}".`,
            'Pass offset as a finite number in meters.',
          ),
        }
      }
      if (align !== 'center' && rawInput.offset < 0) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `offset (${rawInput.offset} m) cannot be negative when align is "${align}".`,
            'Pass offset >= 0 m, or use align: "center" for signed offsets.',
          ),
        }
      }
      const rounded = roundToGrid(rawInput.offset)
      if (align !== 'center' || rounded !== 0) {
        normalized.offset = rounded
      }
    } else if (align !== 'center') {
      normalized.offset = DEFAULT_EDGE_ALIGN_OFFSET_M
      defaultsUsed.push(`offset = ${formatNumber(DEFAULT_EDGE_ALIGN_OFFSET_M)} m`)
    }
  }

  // Validate gap
  if (rawInput.gap !== undefined) {
    if (typeof rawInput.gap !== 'number' || !Number.isFinite(rawInput.gap) || rawInput.gap < 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid gap "${String(rawInput.gap)}".`,
          'Pass gap as a non-negative number in meters (>= 0).',
        ),
      }
    }
    const roundedGap = roundToGrid(rawInput.gap)
    if (roundedGap > 0) {
      if (wallAttached) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            '"gap" is not allowed for wall-attached items.',
            'Remove "gap" when placing a wall-attached item.',
          ),
        }
      }
      if (anchorKind === 'at') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            '"gap" cannot be combined with "at".',
            'Remove "gap" when placing at explicit coordinates.',
          ),
        }
      }
      if ((anchorKind === 'in' || anchorKind === 'on') && align === 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `gap > 0 with "${anchorKind}" requires an edge or corner align.`,
            'Specify align ("north", "south", "east", "west", or a corner) when using gap.',
          ),
        }
      }
      normalized.gap = roundedGap
    }
  }

  // Validate facing (non-wall only)
  if (!wallAttached) {
    if (rawInput.facing !== undefined) {
      if (typeof rawInput.facing !== 'string') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid facing "${String(rawInput.facing)}".`,
            'Use one of: "north", "south", "east", "west".',
          ),
        }
      }
      const trimmedFacing = rawInput.facing.trim()
      if (FORBIDDEN_DIRECTION_RE.test(trimmedFacing)) {
        return { ok: false, error: invalidDirectionError(trimmedFacing) }
      }
      const lower = trimmedFacing.toLowerCase()
      if (!ITEM_FACINGS.includes(lower as ItemFacing)) {
        return {
          ok: false,
          error: toolError(
            'invalid_direction',
            `Invalid facing "${rawInput.facing}".`,
            'Use only cardinal directions: "north", "south", "east", "west".',
          ),
        }
      }
      normalized.facing = lower as ItemFacing
    } else {
      const defaultFacing: ItemFacing =
        anchorKind === 'against' && againstParsed ? oppositeSide(againstParsed.side) : 'south'
      normalized.facing = defaultFacing
      defaultsUsed.push(`facing = ${defaultFacing}`)
    }
  }

  // Validate elevation (wall-attached only)
  if (wallAttached) {
    if (rawInput.elevation !== undefined) {
      if (
        typeof rawInput.elevation !== 'number' ||
        !Number.isFinite(rawInput.elevation) ||
        rawInput.elevation < 0
      ) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid elevation "${String(rawInput.elevation)}".`,
            'Pass elevation as a non-negative number in meters (>= 0).',
          ),
        }
      }
      normalized.elevation = roundToGrid(rawInput.elevation)
    } else {
      const defElev = defaultWallItemElevation(asset.id)
      normalized.elevation = defElev
      defaultsUsed.push(`elevation = ${formatNumber(defElev)} m`)
    }
  }

  return {
    ok: true,
    value: {
      bss: normalized,
      anchorKind,
      ...(againstParsed ? { againstParsed } : {}),
      defaultsUsed,
    },
  }
}

export function itemWorldSpansForFacing(
  dimensions: readonly [number, number, number],
  facing: ItemFacing,
): { spanX: number; spanZ: number } {
  const [w, , d] = dimensions
  if (facing === 'east' || facing === 'west') {
    return { spanX: d, spanZ: w }
  }
  return { spanX: w, spanZ: d }
}

const FLOOR_UNDERLAY_RE =
  /(?:^|[^a-z])(?:rugs?|carpets?|tapis|(?:floor|parking)[ -]?mats?|parking[ -]?spots?)(?![a-z])/i

export function isFloorUnderlayItem(item: ItemNode): boolean {
  if (!isLowProfileItemSurface(item)) return false
  const text = `${item.asset.id} ${item.asset.name} ${item.asset.category ?? ''}`
  return FLOOR_UNDERLAY_RE.test(text)
}

/**
 * Resolve an item's level-space pose (position + yaw) by walking parent ItemNodes,
 * or return null for wall-hosted items (whose coordinates are wall-local).
 */
export function resolveItemLevelPose(
  item: ItemNode,
  nodes: Readonly<Record<string, AnyNode>>,
): { position: [number, number, number]; yaw: number } | null {
  let [x, y, z] = item.position
  let yaw = item.rotation[1] ?? 0
  let parent = item.parentId ? nodes[item.parentId] : undefined
  const seen = new Set<string>()
  while (parent && parent.type !== 'level') {
    if (seen.has(parent.id)) return null
    seen.add(parent.id)
    if (parent.type === 'wall') return null
    if (parent.type !== 'item') break
    const turn = parent.rotation[1] ?? 0
    const [px, py, pz] = parent.position
    const rx = x * Math.cos(turn) + z * Math.sin(turn)
    const rz = -x * Math.sin(turn) + z * Math.cos(turn)
    x = px + rx
    y = py + y
    z = pz + rz
    yaw += turn
    parent = parent.parentId ? nodes[parent.parentId] : undefined
  }
  return { position: [x, y, z], yaw }
}

/**
 * Compute an item's world-space plan AABB in its level frame (null for wall-hosted items).
 */
export function resolveItemPlanAabbInLevel(
  item: ItemNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PlanAabb | null {
  const pose = resolveItemLevelPose(item, nodes)
  if (!pose) return null
  return itemNodePlanAabb({
    ...item,
    position: pose.position,
    rotation: [item.rotation[0] ?? 0, pose.yaw, item.rotation[2] ?? 0],
  })
}

/**
 * Compute world-space rotated rectangle corners in cyclic order (CCW/CW, non-self-intersecting).
 */
export function itemFootprintPolygon(item: ItemNode): [number, number][] {
  const [w, , d] = getScaledDimensions(item)
  const yaw = item.rotation?.[1] ?? 0
  const hw = w / 2
  const hd = d / 2
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  return (
    [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ] as const
  ).map(([lx, lz]) => [
    item.position[0] + lx * cos + lz * sin,
    item.position[2] - lx * sin + lz * cos,
  ])
}

export type PlaceItemEntry = {
  assetId: string
  x: number
  z: number
  y?: number
  rotation?: number
  targetNodeId?: string
}

export type ResolvedItemPlacement = {
  entry: PlaceItemEntry
  bss: ItemBssObject
  summary: string
}

const AXIS_EPS = 1e-3
const LINE_MATCH_EPS = 1e-2

function classifyCollinearWall(
  start: readonly [number, number],
  end: readonly [number, number],
  axis: 'H' | 'V',
  coord: number,
  edgeMin: number,
  edgeMax: number,
): { min: number; max: number; length: number } | null {
  const sameAxis =
    axis === 'H'
      ? Math.abs(start[1] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[1] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[0] - start[0]) > AXIS_EPS
      : Math.abs(start[0] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[0] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[1] - start[1]) > AXIS_EPS
  if (!sameAxis) return null
  const a = axis === 'H' ? start[0] : start[1]
  const b = axis === 'H' ? end[0] : end[1]
  const min = Math.min(a, b)
  const max = Math.max(a, b)
  if (max <= edgeMin + AXIS_EPS || min >= edgeMax - AXIS_EPS) return null
  return { min, max, length: Math.hypot(end[0] - start[0], end[1] - start[1]) }
}

function findWallForRoomEdge(
  nodes: Readonly<Record<string, AnyNode>>,
  room: ZoneNode,
  side: OpeningSide,
  targetAlongCoord: number,
): { ok: true; wall: WallNode } | { ok: false; error: ToolErrorResult } {
  const edge = roomEdgeSpan(room, side)
  const allNodes = Object.values(nodes)
  const floorWalls = allNodes.filter(
    (n): n is WallNode => n.type === 'wall' && n.parentId === room.parentId,
  )

  const collinear: Array<{ wall: WallNode; min: number; max: number; length: number }> = []
  for (const wall of floorWalls) {
    if (Math.abs(wall.curveOffset ?? 0) > AXIS_EPS) continue
    const seg = classifyCollinearWall(
      wall.start,
      wall.end,
      edge.axis,
      edge.coord,
      edge.min,
      edge.max,
    )
    if (seg) collinear.push({ wall, ...seg })
  }

  if (collinear.length === 0) {
    return {
      ok: false,
      error: toolError(
        'wall_not_found',
        `No physical wall exists on "${room.name} / ${side} wall".`,
        'Check the floor plan with view_plan and choose a wall side that is not open.',
      ),
    }
  }

  const containing = collinear.filter(
    (s) => targetAlongCoord >= s.min - AXIS_EPS && targetAlongCoord <= s.max + AXIS_EPS,
  )
  if (containing.length > 0) {
    containing.sort((a, b) => b.length - a.length)
    return { ok: true, wall: containing[0]!.wall }
  }

  const floorSeps = allNodes.filter(
    (n): n is SeparatorNode => n.type === 'separator' && n.parentId === room.parentId,
  )
  const onSeparator = floorSeps.some((sep) => {
    const seg = classifyCollinearWall(sep.start, sep.end, edge.axis, edge.coord, edge.min, edge.max)
    return (
      seg !== null &&
      targetAlongCoord >= seg.min - AXIS_EPS &&
      targetAlongCoord <= seg.max + AXIS_EPS
    )
  })
  if (onSeparator) {
    return {
      ok: false,
      error: toolError(
        'wall_not_found',
        `No physical wall exists at that position on "${room.name} / ${side} wall" because it is an open side.`,
        'Place the item on the walled section or choose another wall.',
      ),
    }
  }

  collinear.sort((a, b) => {
    const dA = targetAlongCoord < a.min ? a.min - targetAlongCoord : targetAlongCoord - a.max
    const dB = targetAlongCoord < b.min ? b.min - targetAlongCoord : targetAlongCoord - b.max
    return dA - dB
  })
  return { ok: true, wall: collinear[0]!.wall }
}

function alignWithinRect(
  rect: Rect2D,
  spanX: number,
  spanZ: number,
  align: ItemAlign,
  gap = 0,
): { x: number; z: number } {
  let x: number
  if (align === 'west' || align === 'north-west' || align === 'south-west') {
    x = rect.minX + gap + spanX / 2
  } else if (align === 'east' || align === 'north-east' || align === 'south-east') {
    x = rect.maxX - gap - spanX / 2
  } else {
    x = (rect.minX + rect.maxX) / 2
  }

  let z: number
  if (align === 'north' || align === 'north-west' || align === 'north-east') {
    z = rect.minZ + gap + spanZ / 2
  } else if (align === 'south' || align === 'south-west' || align === 'south-east') {
    z = rect.maxZ - gap - spanZ / 2
  } else {
    z = (rect.minZ + rect.maxZ) / 2
  }

  return { x: Number(x.toFixed(4)), z: Number(z.toFixed(4)) }
}

function computeAlongEdgeCoord(
  edgeMin: number,
  edgeMax: number,
  spanAlong: number,
  align: ItemAlign,
  offset: number | undefined,
): number {
  if (align === 'center') {
    return Number(((edgeMin + edgeMax) / 2 + (offset ?? 0)).toFixed(4))
  }
  const appliedOffset = offset ?? DEFAULT_EDGE_ALIGN_OFFSET_M
  if (align === 'west' || align === 'north') {
    return Number((edgeMin + appliedOffset + spanAlong / 2).toFixed(4))
  }
  return Number((edgeMax - appliedOffset - spanAlong / 2).toFixed(4))
}

function findRoomForTargetFloor(
  nodes: Readonly<Record<string, AnyNode>>,
  targetFloor: LevelNode,
  orderedFloors: readonly LevelNode[],
  roomQuery: string,
): { ok: true; room: ZoneNode } | { ok: false; error: ToolErrorResult } {
  const allRooms = Object.values(nodes).filter(
    (n): n is ZoneNode =>
      n.type === 'zone' && (n.spaceRole === 'room' || n.spaceRole === undefined),
  )
  const floorRooms = allRooms.filter((r) => r.parentId === targetFloor.id)
  const key = normalizeName(roomQuery)
  const match = floorRooms.find((r) => normalizeName(r.name) === key)
  if (match) return { ok: true, room: match }

  const elsewhere = allRooms.find((r) => normalizeName(r.name) === key)
  if (elsewhere) {
    const otherFloor = orderedFloors.find((f) => f.id === elsewhere.parentId)
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Room "${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
        `Choose a room on ${getFloorLabel(targetFloor)}, or change "floor".`,
      ),
    }
  }

  const names = floorRooms.map((r) => r.name)
  const closest = findClosestNames(roomQuery, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Rooms on ${getFloorLabel(targetFloor)}: ${names.map((n) => `"${n}"`).join(', ')}.`
        : `No rooms exist on ${getFloorLabel(targetFloor)} yet. Call create_room first.`
  return {
    ok: false,
    error: toolError('unknown_name', `No room has the name "${roomQuery}".`, fix),
  }
}

function findCeilingCoveringRoomOrPoint(
  nodes: Readonly<Record<string, AnyNode>>,
  floorId: string,
  room: ZoneNode | null,
  point: readonly [number, number],
): CeilingNode | undefined {
  const ceilings = Object.values(nodes).filter(
    (n): n is CeilingNode => n.type === 'ceiling' && n.parentId === floorId,
  )
  if (room) {
    const byZone = ceilings.find((c) => c.zoneId === room.id)
    if (byZone) return byZone
  }
  return ceilings.find(
    (c) =>
      c.polygon.length >= 3 &&
      containsPoint(
        [
          {
            outer: c.polygon as [number, number][],
            holes: (c.holes as [number, number][][]) ?? [],
          },
        ],
        [point[0], point[1]],
      ),
  )
}

function collectFloorSideTargets(
  nodes: Readonly<Record<string, AnyNode>>,
  floorId: string,
  excludeItemId?: string,
): Array<{
  id: string
  kind: 'room' | 'stair' | 'light_well' | 'item'
  name: string
  bounds: Rect2D
  floorId: string | null
}> {
  const list: Array<{
    id: string
    kind: 'room' | 'stair' | 'light_well' | 'item'
    name: string
    bounds: Rect2D
    floorId: string | null
  }> = []

  for (const node of Object.values(nodes)) {
    if (node.type === 'zone' && (node.spaceRole === 'room' || node.spaceRole === undefined)) {
      if (node.polygon.length >= 3) {
        list.push({
          id: node.id,
          kind: 'room',
          name: node.name,
          floorId: node.parentId ?? null,
          bounds: polygonBounds(node.polygon),
        })
      }
    } else if (node.type === 'stair') {
      const aabb = getStairBounds(node, nodes)
      if (aabb) {
        list.push({
          id: node.id,
          kind: 'stair',
          name: node.name ?? 'Stair',
          floorId: node.fromLevelId ?? node.parentId ?? null,
          bounds: aabb,
        })
      }
    } else if (isLightWellNode(node)) {
      const lw = node as FloorOpeningNode
      if (lw.polygon.length >= 3) {
        list.push({
          id: lw.id,
          kind: 'light_well',
          name: lw.name ?? 'Light Well',
          floorId: lw.parentId ?? null,
          bounds: polygonBounds(lw.polygon),
        })
      }
    } else if (node.type === 'item' && node.id !== excludeItemId) {
      const itemFloorId =
        node.parentId && nodes[node.parentId]?.type === 'level' ? node.parentId : null
      if (itemFloorId === floorId) {
        const aabb = resolveItemPlanAabbInLevel(node, nodes)
        if (aabb) {
          list.push({
            id: node.id,
            kind: 'item',
            name: node.name ?? node.asset.name,
            floorId: itemFloorId,
            bounds: aabb,
          })
        }
      } else if (node.parentId && nodes[node.parentId]?.type === 'level') {
        const aabb = resolveItemPlanAabbInLevel(node, nodes)
        if (aabb) {
          list.push({
            id: node.id,
            kind: 'item',
            name: node.name ?? node.asset.name,
            floorId: node.parentId,
            bounds: aabb,
          })
        }
      }
    }
  }
  return list
}

export function resolveItemPlacement(params: {
  validated: ValidatedItemBss
  asset: CatalogAsset
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  nodes: Readonly<Record<string, AnyNode>>
  lotBounds: LotBounds
  excludeItemId?: string
}): { ok: true; value: ResolvedItemPlacement } | { ok: false; error: ToolErrorResult } {
  const { validated, asset, targetFloor, orderedFloors, nodes, lotBounds, excludeItemId } = params
  const bss: ItemBssObject = { ...validated.bss }
  const dims = (asset.dimensions ?? [1, 1, 1]) as [number, number, number]
  const wallAttached = isWallAttachedAsset(asset)
  const ceilingAttached = isCeilingAttachedAsset(asset)
  const gap = bss.gap ?? 0

  // 1. against: "<room> / <side> wall"
  if (validated.anchorKind === 'against' && validated.againstParsed) {
    const roomRes = findRoomForTargetFloor(
      nodes,
      targetFloor,
      orderedFloors,
      validated.againstParsed.room,
    )
    if (!roomRes.ok) return roomRes
    const room = roomRes.room
    const side = validated.againstParsed.side
    bss.against = `${room.name} / ${side} wall`

    const align: ItemAlign = bss.align ?? 'center'
    const edgeAlign: OpeningAlign | undefined =
      align === 'center' ||
      align === 'north' ||
      align === 'south' ||
      align === 'east' ||
      align === 'west'
        ? align
        : undefined
    const edge = roomEdgeSpan(room, side, edgeAlign)
    const isH = side === 'north' || side === 'south'

    let spanAlongWall: number
    let depthPerpToWall: number
    if (wallAttached) {
      spanAlongWall = dims[0]
      depthPerpToWall = dims[2]
    } else {
      const facing = bss.facing ?? oppositeSide(side)
      const { spanX, spanZ } = itemWorldSpansForFacing(dims, facing)
      spanAlongWall = isH ? spanX : spanZ
      depthPerpToWall = isH ? spanZ : spanX
    }

    const alongCoord = computeAlongEdgeCoord(edge.min, edge.max, spanAlongWall, align, bss.offset)
    const wallRes = findWallForRoomEdge(nodes, room, side, alongCoord)
    if (!wallRes.ok) return wallRes
    const wall = wallRes.wall

    if (wallAttached) {
      // Push 0.05 m into the room interior from wall centerline so placeItems's onWall selects the inward face.
      const push = 0.05
      const x =
        side === 'west' ? edge.coord + push : side === 'east' ? edge.coord - push : alongCoord
      const z =
        side === 'north' ? edge.coord + push : side === 'south' ? edge.coord - push : alongCoord
      const elevation = bss.elevation ?? defaultWallItemElevation(asset.id)
      return {
        ok: true,
        value: {
          bss,
          entry: {
            assetId: asset.id,
            x: Number(x.toFixed(4)),
            z: Number(z.toFixed(4)),
            y: elevation,
            targetNodeId: wall.id,
          },
          summary: `against ${bss.against}, elevation ${formatNumber(elevation)} m`,
        },
      }
    }

    // Floor-standing item against wall inner face + gap
    const wallThickness = wall.thickness ?? DEFAULT_INTERIOR_WALL_THICKNESS_M
    const distFromCenterline = wallThickness / 2 + gap + depthPerpToWall / 2
    const x =
      side === 'west'
        ? edge.coord + distFromCenterline
        : side === 'east'
          ? edge.coord - distFromCenterline
          : alongCoord
    const z =
      side === 'north'
        ? edge.coord + distFromCenterline
        : side === 'south'
          ? edge.coord - distFromCenterline
          : alongCoord
    const facing = bss.facing ?? oppositeSide(side)
    return {
      ok: true,
      value: {
        bss,
        entry: {
          assetId: asset.id,
          x: Number(x.toFixed(4)),
          z: Number(z.toFixed(4)),
          rotation: facingToRotationDeg(facing),
        },
        summary: `against ${bss.against}, facing ${facing}`,
      },
    }
  }

  const facing = bss.facing ?? 'south'
  const { spanX, spanZ } = itemWorldSpansForFacing(dims, facing)

  // 2. in: "<room>"
  if (validated.anchorKind === 'in' && bss.in !== undefined) {
    const roomRes = findRoomForTargetFloor(nodes, targetFloor, orderedFloors, bss.in)
    if (!roomRes.ok) return roomRes
    const room = roomRes.room
    bss.in = room.name
    const rb = polygonBounds(room.polygon)
    const align: ItemAlign = bss.align ?? 'center'
    const { x, z } = alignWithinRect(rb, spanX, spanZ, align, gap)

    if (room.polygon.length >= 3) {
      const roomPoly = [
        {
          outer: room.polygon as [number, number][],
          holes: (room.holes as [number, number][][]) ?? [],
        },
      ]
      if (!containsPoint(roomPoly, [x, z])) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Placement for "${asset.name}" with align "${align}" falls outside "${room.name}"'s remaining floor area (or inside a nested room/hole).`,
            `Choose another align (e.g. "west", "east", "south-west"), use "against: \\"${room.name} / <side> wall\\"", or place with at: { x, z }.`,
          ),
        }
      }
    }

    if (ceilingAttached) {
      const ceiling = findCeilingCoveringRoomOrPoint(nodes, targetFloor.id, room, [x, z])
      if (!ceiling) {
        return {
          ok: false,
          error: toolError(
            'ceiling_not_found',
            `Room "${room.name}" does not have a ceiling to attach "${asset.name}".`,
            'Choose an enclosed indoor room with a ceiling, or use a floor-standing or wall-attached item.',
          ),
        }
      }
      return {
        ok: true,
        value: {
          bss,
          entry: {
            assetId: asset.id,
            x,
            z,
            rotation: facingToRotationDeg(facing),
            targetNodeId: ceiling.id,
          },
          summary: `on ceiling of "${room.name}", facing ${facing}`,
        },
      }
    }

    return {
      ok: true,
      value: {
        bss,
        entry: {
          assetId: asset.id,
          x,
          z,
          rotation: facingToRotationDeg(facing),
        },
        summary: `in "${room.name}", facing ${facing}`,
      },
    }
  }

  // 3. on: "<item>"
  if (validated.anchorKind === 'on' && bss.on !== undefined) {
    const allItems = Object.values(nodes).filter(
      (n): n is ItemNode => n.type === 'item' && n.id !== excludeItemId,
    )
    const key = normalizeName(bss.on)
    const hostItem = allItems.find(
      (i) => typeof i.name === 'string' && normalizeName(i.name) === key,
    )
    if (!hostItem) {
      const candidateNames = allItems
        .filter((i) => i.asset.surface !== undefined && !i.asset.attachTo)
        .map((i) => i.name ?? i.asset.name)
      const closest = findClosestNames(bss.on, candidateNames)
      const fix =
        closest.length > 0
          ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
          : candidateNames.length > 0
            ? `Available surface items: ${candidateNames.map((n) => `"${n}"`).join(', ')}.`
            : 'Create a floor-standing surface item (such as a table or TV stand) first.'
      return {
        ok: false,
        error: toolError('unknown_name', `No item has the name "${bss.on}".`, fix),
      }
    }

    const hostParent = hostItem.parentId ? nodes[hostItem.parentId] : undefined
    if (hostParent?.type !== 'level') {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Item "${hostItem.name ?? hostItem.asset.name}" is not standing on a floor and cannot host other items via "on".`,
          'Place this item on a floor-standing item that has a surface (e.g. a table, desk, or TV stand).',
        ),
      }
    }
    if (hostParent.id !== targetFloor.id) {
      const otherFloor = orderedFloors.find((f) => f.id === hostParent.id)
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Item "${hostItem.name ?? hostItem.asset.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
          `Set floor to match "${hostItem.name ?? hostItem.asset.name}", or choose an item on ${getFloorLabel(targetFloor)}.`,
        ),
      }
    }
    if (hostItem.asset.surface?.height === undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Item "${hostItem.name ?? hostItem.asset.name}" (${hostItem.asset.id}) does not have a surface for placing other items.`,
          'Choose a host item that has a surface (e.g. tv-stand, coffee-table, dining-table, bedside-table, kitchen-counter).',
        ),
      }
    }

    const hostName = hostItem.name ?? hostItem.asset.name
    bss.on = hostName
    const [hw, , hd] = getScaledDimensions(hostItem)
    const hostYaw = hostItem.rotation[1] ?? 0
    const cos = Math.abs(Math.cos(hostYaw))
    const sin = Math.abs(Math.sin(hostYaw))
    const hostSpanX = hw * cos + hd * sin
    const hostSpanZ = hw * sin + hd * cos
    const hostRect: Rect2D = {
      minX: hostItem.position[0] - hostSpanX / 2,
      maxX: hostItem.position[0] + hostSpanX / 2,
      minZ: hostItem.position[2] - hostSpanZ / 2,
      maxZ: hostItem.position[2] + hostSpanZ / 2,
    }
    const align: ItemAlign = bss.align ?? 'center'
    const { x, z } = alignWithinRect(hostRect, spanX, spanZ, align, gap)
    return {
      ok: true,
      value: {
        bss,
        entry: {
          assetId: asset.id,
          x,
          z,
          rotation: facingToRotationDeg(facing),
          targetNodeId: hostItem.id,
        },
        summary: `on "${hostName}", facing ${facing}`,
      },
    }
  }

  // 4. <side>_of: "<name>"
  if (
    validated.anchorKind === 'north_of' ||
    validated.anchorKind === 'south_of' ||
    validated.anchorKind === 'east_of' ||
    validated.anchorKind === 'west_of'
  ) {
    const refName = bss[validated.anchorKind]!
    const allTargets = collectFloorSideTargets(nodes, targetFloor.id, excludeItemId)
    const sameFloorTargets = allTargets.filter((t) => t.floorId === targetFloor.id)
    const refKey = normalizeName(refName)
    const match = sameFloorTargets.find((t) => normalizeName(t.name) === refKey)
    if (!match) {
      const elsewhere = allTargets.find((t) => normalizeName(t.name) === refKey)
      if (elsewhere) {
        const otherFloor = orderedFloors.find((f) => f.id === elsewhere.floorId)
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
            `Reference a room, item, stair, or light well on ${getFloorLabel(targetFloor)}.`,
          ),
        }
      }
      const names = sameFloorTargets.map((t) => t.name)
      const closest = findClosestNames(refName, names)
      const fix =
        closest.length > 0
          ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
          : names.length > 0
            ? `Available targets on ${getFloorLabel(targetFloor)}: ${names.map((n) => `"${n}"`).join(', ')}.`
            : `Create a room or item on ${getFloorLabel(targetFloor)} first.`
      return {
        ok: false,
        error: toolError(
          'unknown_name',
          `No room, item, stair, or light well has the name "${refName}".`,
          fix,
        ),
      }
    }

    bss[validated.anchorKind] = match.name
    const tb = match.bounds
    let x: number
    let z: number
    if (validated.anchorKind === 'north_of' || validated.anchorKind === 'south_of') {
      const align = bss.align ?? 'west'
      if (align === 'east') x = tb.maxX - spanX / 2
      else if (align === 'center') x = (tb.minX + tb.maxX) / 2
      else x = tb.minX + spanX / 2
      z =
        validated.anchorKind === 'north_of' ? tb.minZ - gap - spanZ / 2 : tb.maxZ + gap + spanZ / 2
    } else {
      const align = bss.align ?? 'north'
      if (align === 'south') z = tb.maxZ - spanZ / 2
      else if (align === 'center') z = (tb.minZ + tb.maxZ) / 2
      else z = tb.minZ + spanZ / 2
      x = validated.anchorKind === 'west_of' ? tb.minX - gap - spanX / 2 : tb.maxX + gap + spanX / 2
    }

    const wx = Number(x.toFixed(4))
    const wz = Number(z.toFixed(4))
    if (ceilingAttached) {
      const ceiling = findCeilingCoveringRoomOrPoint(nodes, targetFloor.id, null, [wx, wz])
      if (!ceiling) {
        return {
          ok: false,
          error: toolError(
            'ceiling_not_found',
            `No ceiling covers that position on ${getFloorLabel(targetFloor)}.`,
            'Place ceiling-attached items inside an indoor enclosed room with a ceiling.',
          ),
        }
      }
      return {
        ok: true,
        value: {
          bss,
          entry: {
            assetId: asset.id,
            x: wx,
            z: wz,
            rotation: facingToRotationDeg(facing),
            targetNodeId: ceiling.id,
          },
          summary: `${validated.anchorKind} "${match.name}", facing ${facing}`,
        },
      }
    }

    return {
      ok: true,
      value: {
        bss,
        entry: {
          assetId: asset.id,
          x: wx,
          z: wz,
          rotation: facingToRotationDeg(facing),
        },
        summary: `${validated.anchorKind} "${match.name}", facing ${facing}`,
      },
    }
  }

  // 5. from: "lot <side> edge"
  if (validated.anchorKind === 'from' && bss.from !== undefined) {
    let x: number
    let z: number
    if (bss.from === 'lot north edge' || bss.from === 'lot south edge') {
      const align = bss.align ?? 'west'
      if (align === 'east') x = lotBounds.maxX - spanX / 2
      else if (align === 'center') x = (lotBounds.minX + lotBounds.maxX) / 2
      else x = lotBounds.minX + spanX / 2
      z =
        bss.from === 'lot north edge'
          ? lotBounds.minZ + gap + spanZ / 2
          : lotBounds.maxZ - gap - spanZ / 2
    } else {
      const align = bss.align ?? 'north'
      if (align === 'south') z = lotBounds.maxZ - spanZ / 2
      else if (align === 'center') z = (lotBounds.minZ + lotBounds.maxZ) / 2
      else z = lotBounds.minZ + spanZ / 2
      x =
        bss.from === 'lot west edge'
          ? lotBounds.minX + gap + spanX / 2
          : lotBounds.maxX - gap - spanX / 2
    }

    const wx = Number(x.toFixed(4))
    const wz = Number(z.toFixed(4))
    if (ceilingAttached) {
      const ceiling = findCeilingCoveringRoomOrPoint(nodes, targetFloor.id, null, [wx, wz])
      if (!ceiling) {
        return {
          ok: false,
          error: toolError(
            'ceiling_not_found',
            `No ceiling covers that position on ${getFloorLabel(targetFloor)}.`,
            'Place ceiling-attached items inside an indoor enclosed room with a ceiling.',
          ),
        }
      }
      return {
        ok: true,
        value: {
          bss,
          entry: {
            assetId: asset.id,
            x: wx,
            z: wz,
            rotation: facingToRotationDeg(facing),
            targetNodeId: ceiling.id,
          },
          summary: `from ${bss.from}, facing ${facing}`,
        },
      }
    }

    return {
      ok: true,
      value: {
        bss,
        entry: {
          assetId: asset.id,
          x: wx,
          z: wz,
          rotation: facingToRotationDeg(facing),
        },
        summary: `from ${bss.from}, facing ${facing}`,
      },
    }
  }

  // 6. at: { x, z }
  const at = bss.at!
  if (ceilingAttached) {
    const ceiling = findCeilingCoveringRoomOrPoint(nodes, targetFloor.id, null, [at.x, at.z])
    if (!ceiling) {
      return {
        ok: false,
        error: toolError(
          'ceiling_not_found',
          `No ceiling covers (${formatNumber(at.x)}, ${formatNumber(at.z)}) on ${getFloorLabel(targetFloor)}.`,
          'Place ceiling-attached items inside an indoor enclosed room with a ceiling.',
        ),
      }
    }
    return {
      ok: true,
      value: {
        bss,
        entry: {
          assetId: asset.id,
          x: at.x,
          z: at.z,
          rotation: facingToRotationDeg(facing),
          targetNodeId: ceiling.id,
        },
        summary: `at (${formatNumber(at.x)}, ${formatNumber(at.z)}), facing ${facing}`,
      },
    }
  }

  return {
    ok: true,
    value: {
      bss,
      entry: {
        assetId: asset.id,
        x: at.x,
        z: at.z,
        rotation: facingToRotationDeg(facing),
      },
      summary: `at (${formatNumber(at.x)}, ${formatNumber(at.z)}), facing ${facing}`,
    },
  }
}

function getWallWorldCoordForItem(item: ItemNode, wall: WallNode, axis: 'H' | 'V'): number {
  const len = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
  const frac = len > 1e-6 ? item.position[0] / len : 0.5
  return axis === 'H'
    ? wall.start[0] + (wall.end[0] - wall.start[0]) * frac
    : wall.start[1] + (wall.end[1] - wall.start[1]) * frac
}

export function inferWallItemRoomAndSide(
  item: ItemNode,
  wall: WallNode,
  floorRooms: readonly ZoneNode[],
): { room: ZoneNode; side: OpeningSide } | null {
  const wallIsH = Math.abs(wall.start[1] - wall.end[1]) <= 1e-2
  const wallIsV = Math.abs(wall.start[0] - wall.end[0]) <= 1e-2
  if (!wallIsH && !wallIsV) return null
  const axis: 'H' | 'V' = wallIsH ? 'H' : 'V'
  const wallCoord =
    axis === 'H' ? (wall.start[1] + wall.end[1]) / 2 : (wall.start[0] + wall.end[0]) / 2
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const len = Math.hypot(dx, dz)
  const itemAlongCoord = getWallWorldCoordForItem(item, wall, axis)

  // Determine the inward test point 0.05 m off the wall on the mounted side
  let sidePoint: [number, number] | null = null
  if (len > 1e-6 && item.side) {
    const frac = item.position[0] / len
    const bx = wall.start[0] + dx * frac
    const bz = wall.start[1] + dz * frac
    // In onWall: left ('front') normal is (-dz/len, dx/len); 'back' is (+dz/len, -dx/len)
    const sign = item.side === 'front' ? 1 : -1
    const nx = (-dz / len) * sign
    const nz = (dx / len) * sign
    sidePoint = [bx + nx * 0.05, bz + nz * 0.05]
  }

  const sides: readonly OpeningSide[] = axis === 'H' ? ['north', 'south'] : ['west', 'east']
  const candidates: Array<{
    room: ZoneNode
    side: OpeningSide
    matchesSidePoint: boolean
    exactSpan: boolean
  }> = []

  for (const room of floorRooms) {
    if (room.polygon.length < 3) continue
    for (const side of sides) {
      const edge = roomEdgeSpan(room, side)
      if (Math.abs(edge.coord - wallCoord) > 0.02) continue
      const wMin = Math.min(wall.start[axis === 'H' ? 0 : 1], wall.end[axis === 'H' ? 0 : 1])
      const wMax = Math.max(wall.start[axis === 'H' ? 0 : 1], wall.end[axis === 'H' ? 0 : 1])
      if (wMax <= edge.min + 1e-2 || wMin >= edge.max - 1e-2) continue
      const exactSpan = itemAlongCoord >= edge.min - 0.02 && itemAlongCoord <= edge.max + 0.02
      const matchesSidePoint =
        sidePoint !== null &&
        containsPoint(
          [
            {
              outer: room.polygon as [number, number][],
              holes: (room.holes as [number, number][][]) ?? [],
            },
          ],
          sidePoint,
        )
      candidates.push({ room, side, matchesSidePoint, exactSpan })
    }
  }

  if (candidates.length === 0) return null
  const bySide = candidates.find((c) => c.matchesSidePoint)
  if (bySide) return { room: bySide.room, side: bySide.side }

  // Check stored bss.against room name if valid
  const rawBss = item.metadata?.bss
  if (isPlainObject(rawBss) && typeof rawBss.against === 'string') {
    const parsed = parseItemAgainstString(rawBss.against)
    if (parsed.ok) {
      const roomKey = normalizeName(parsed.room)
      const named = candidates.find(
        (c) => normalizeName(c.room.name) === roomKey && c.side === parsed.side,
      )
      if (named) return { room: named.room, side: named.side }
    }
  }

  const exact = candidates.find((c) => c.exactSpan)
  const chosen = exact ?? candidates[0]!
  return { room: chosen.room, side: chosen.side }
}

const RECONCILE_EPS = 0.03

/**
 * Reconcile an `ItemNode`'s stored `metadata.bss` with live 3D geometry in `nodes`.
 * Falls back to reverse-deriving `bss` (or `at: { x, z }`) if missing, stale, or moved.
 */
export function reconcileItemBss(params: {
  item: ItemNode
  nodes: Readonly<Record<string, AnyNode>>
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}): ItemBssObject {
  const { item, nodes, orderedFloors, lotBounds } = params
  const wallAttached = isWallAttachedAsset(item.asset)
  const ceilingAttached = isCeilingAttachedAsset(item.asset)
  const rawBss = item.metadata?.bss
  const assetCatalogShape: CatalogAsset = { ...item.asset }

  if (wallAttached) {
    const actualElevation = roundToGrid(Math.max(0, item.position[1]))
    const wall = item.parentId ? nodes[item.parentId] : undefined
    if (wall?.type === 'wall') {
      const floorRooms = Object.values(nodes).filter(
        (n): n is ZoneNode =>
          n.type === 'zone' &&
          n.parentId === wall.parentId &&
          (n.spaceRole === 'room' || n.spaceRole === undefined),
      )

      const parsed = isPlainObject(rawBss)
        ? validateAndNormalizeItemBss(rawBss, assetCatalogShape)
        : null

      let targetFloor = orderedFloors.find((f) => f.id === wall.parentId)
      if (!targetFloor && wall.parentId && nodes[wall.parentId]?.type === 'level') {
        targetFloor = nodes[wall.parentId] as LevelNode
      }

      if (parsed?.ok && targetFloor) {
        const resolved = resolveItemPlacement({
          validated: parsed.value,
          asset: assetCatalogShape,
          targetFloor,
          orderedFloors,
          nodes,
          lotBounds,
          excludeItemId: item.id,
        })
        if (resolved.ok && resolved.value.entry.targetNodeId === wall.id) {
          const wallIsH = Math.abs(wall.start[1] - wall.end[1]) <= 1e-2
          const axis: 'H' | 'V' = wallIsH ? 'H' : 'V'
          const actualCoord = getWallWorldCoordForItem(item, wall, axis)
          const expectedCoord = wallIsH ? resolved.value.entry.x : resolved.value.entry.z
          const expectedElev = resolved.value.bss.elevation ?? actualElevation
          if (
            Math.abs(actualCoord - expectedCoord) <= RECONCILE_EPS &&
            Math.abs(actualElevation - expectedElev) <= RECONCILE_EPS
          ) {
            return resolved.value.bss
          }
        }
      }

      const inferred = inferWallItemRoomAndSide(item, wall, floorRooms)
      if (inferred) {
        const edge = roomEdgeSpan(inferred.room, inferred.side)
        const actualCoord = getWallWorldCoordForItem(item, wall, edge.axis)
        const edgeCenter = (edge.min + edge.max) / 2
        const centerOffset = roundToGrid(actualCoord - edgeCenter)
        return {
          against: `${inferred.room.name} / ${inferred.side} wall`,
          align: 'center',
          ...(centerOffset !== 0 ? { offset: centerOffset } : {}),
          elevation: actualElevation,
        }
      }
    }
    return {
      at: { x: roundToGrid(item.position[0]), z: roundToGrid(item.position[2]) },
      elevation: actualElevation,
    }
  }

  // Non-wall items (floor, ceiling, or surface-hosted)
  const parent = item.parentId ? nodes[item.parentId] : undefined

  let targetFloorId: string | null = null
  if (parent?.type === 'level') targetFloorId = parent.id
  else if (parent?.type === 'ceiling') targetFloorId = parent.parentId ?? null
  else if (parent?.type === 'item') targetFloorId = parent.parentId ?? null

  const targetFloor = targetFloorId ? orderedFloors.find((f) => f.id === targetFloorId) : undefined

  const pose = resolveItemPlanAabbInLevel(item, nodes)
  const worldX = pose ? (pose.minX + pose.maxX) / 2 : item.position[0]
  const worldZ = pose ? (pose.minZ + pose.maxZ) / 2 : item.position[2]

  let worldYaw = item.rotation[1] ?? 0
  if (parent?.type === 'item') {
    worldYaw += parent.rotation[1] ?? 0
  }
  const actualFacing = yawToFacing(worldYaw)

  const parsed = isPlainObject(rawBss)
    ? validateAndNormalizeItemBss(rawBss, assetCatalogShape)
    : null

  if (parsed?.ok && targetFloor) {
    const resolved = resolveItemPlacement({
      validated: parsed.value,
      asset: assetCatalogShape,
      targetFloor,
      orderedFloors,
      nodes,
      lotBounds,
      excludeItemId: item.id,
    })
    if (resolved.ok) {
      const hostMatches =
        ceilingAttached || parent?.type === 'item'
          ? resolved.value.entry.targetNodeId === item.parentId
          : resolved.value.entry.targetNodeId === undefined
      if (
        hostMatches &&
        Math.abs(worldX - resolved.value.entry.x) <= RECONCILE_EPS &&
        Math.abs(worldZ - resolved.value.entry.z) <= RECONCILE_EPS &&
        resolved.value.bss.facing === actualFacing
      ) {
        return resolved.value.bss
      }
    }
  }

  if (parent?.type === 'item' && parent.name) {
    const dx = Math.abs(worldX - parent.position[0])
    const dz = Math.abs(worldZ - parent.position[2])
    if (dx <= RECONCILE_EPS && dz <= RECONCILE_EPS) {
      return { on: parent.name, align: 'center', facing: actualFacing }
    }
  }

  return {
    at: { x: roundToGrid(worldX), z: roundToGrid(worldZ) },
    facing: actualFacing,
  }
}

export function formatItemDimensions(dimensions: readonly [number, number, number]): string {
  const [w, h, d] = dimensions
  return `${w.toFixed(2)} x ${d.toFixed(2)} x ${h.toFixed(2)} m`
}

export function formatItemPlanDimensions(dimensions: readonly [number, number, number]): string {
  const [w, , d] = dimensions
  return `${w.toFixed(2)} x ${d.toFixed(2)} m`
}
