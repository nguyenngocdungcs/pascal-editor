import {
  type AnyNode,
  getSegmentSlopeFrame,
  isRailingWall,
  type LevelNode,
  type RoofNode,
  type RoofSegmentNode,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, LOT_MAX_M, roundToGrid } from '../../helpers/units'
import {
  FORBIDDEN_DIRECTION_RE,
  getAllLightWells,
  invalidDirectionError,
} from '../cross-floor/placement'
import { getFloorLabel } from '../floors/helpers'
import { isPlainObject, type LotBounds, polygonBounds, type Rect2D } from '../rooms/bss'
import { getAllProjectRooms } from '../rooms/helpers'
import { getRoofWorldBounds } from './helpers'

export const ROOF_TYPES = ['flat', 'gable', 'hip', 'shed', 'mansard', 'barrel'] as const
export type AiRoofType = (typeof ROOF_TYPES)[number]

export const ROOF_SYSTEMS = ['standard', 'glazed'] as const
export type AiRoofSystem = (typeof ROOF_SYSTEMS)[number]

export const ROOF_RIDGES = ['east-west', 'north-south'] as const
export type RoofRidge = (typeof ROOF_RIDGES)[number]

export const ROOF_FROM_EDGES = [
  'lot north edge',
  'lot south edge',
  'lot east edge',
  'lot west edge',
] as const
export type RoofFromEdge = (typeof ROOF_FROM_EDGES)[number]

export const ROOF_ALIGNS = ['center', 'north', 'south', 'east', 'west'] as const
export type RoofAlign = (typeof ROOF_ALIGNS)[number]

export const ROOF_MIN_SIZE_M = 0.5
export const ROOF_MIN_PITCH_DEG = 0
export const ROOF_MAX_PITCH_DEG = 60
export const ROOF_MIN_OVERHANG_M = 0
export const ROOF_MAX_OVERHANG_M = 2.0
export const ROOF_MIN_WALL_HEIGHT_M = 0
export const ROOF_MAX_WALL_HEIGHT_M = 1.5

export function isRidgeRoofType(type: AiRoofType): boolean {
  return type === 'gable' || type === 'shed' || type === 'barrel'
}

export function isGlazedSupportedRoofType(type: AiRoofType): boolean {
  return type === 'gable' || type === 'shed' || type === 'barrel'
}

export type RoofOverhangSides = {
  north: number
  south: number
  east: number
  west: number
}
export type RoofOverhang = number | RoofOverhangSides

export function defaultOverhangForType(roofType: AiRoofType): number {
  return roofType === 'flat' ? 0.3 : 0.6
}

export function resolveOverhangSides(
  overhang: RoofOverhang | undefined,
  roofType: AiRoofType,
): RoofOverhangSides {
  if (typeof overhang === 'number') {
    return { north: overhang, south: overhang, east: overhang, west: overhang }
  }
  if (overhang !== undefined) {
    return {
      north: overhang.north,
      south: overhang.south,
      east: overhang.east,
      west: overhang.west,
    }
  }
  const def = defaultOverhangForType(roofType)
  return { north: def, south: def, east: def, west: def }
}

export function isUniformOverhang(sides: RoofOverhangSides): boolean {
  return sides.north === sides.south && sides.south === sides.east && sides.east === sides.west
}

export function formatRoofOverhang(overhang: RoofOverhang): string {
  if (typeof overhang === 'number') {
    return `${formatNumber(overhang)} m`
  }
  return `N ${formatNumber(overhang.north)} / S ${formatNumber(overhang.south)} / E ${formatNumber(overhang.east)} / W ${formatNumber(overhang.west)} m`
}

export function expandRectByOverhang(rect: Rect2D, sides: RoofOverhangSides): Rect2D {
  return {
    minX: Number((rect.minX - sides.west).toFixed(4)),
    maxX: Number((rect.maxX + sides.east).toFixed(4)),
    minZ: Number((rect.minZ - sides.north).toFixed(4)),
    maxZ: Number((rect.maxZ + sides.south).toFixed(4)),
  }
}

export type RoofBssObject = {
  cover?: 'floor'
  over?: string
  from?: RoofFromEdge
  north_of?: string
  south_of?: string
  east_of?: string
  west_of?: string
  at?: { x: number; z: number }
  width?: number | 'full'
  depth?: number | 'full'
  align?: RoofAlign
  gap?: number
  pitch?: number
  overhang?: RoofOverhang
  ridge?: RoofRidge
  wall_height?: number
}

export const RoofBssInputSchema = z
  .object({
    cover: z.literal('floor').optional().describe('Cover the entire floor footprint (default).'),
    over: z
      .string()
      .optional()
      .describe('Cover a single named room or light well on the target floor.'),
    from: z
      .string()
      .optional()
      .describe(
        'Place a custom roof rectangle relative to a lot edge: "lot north edge", "lot south edge", "lot east edge", or "lot west edge".',
      ),
    north_of: z.string().optional().describe('Place touching north of a room or light well.'),
    south_of: z.string().optional().describe('Place touching south of a room or light well.'),
    east_of: z.string().optional().describe('Place touching east of a room or light well.'),
    west_of: z.string().optional().describe('Place touching west of a room or light well.'),
    at: z
      .object({ x: z.number(), z: z.number() })
      .optional()
      .describe(
        'South-west corner of a custom roof rectangle in meters from the south-west lot corner.',
      ),
    width: z
      .union([z.number(), z.literal('full')])
      .optional()
      .describe('East-west width in meters (>= 0.5) or "full" for custom roof rectangles.'),
    depth: z
      .union([z.number(), z.literal('full')])
      .optional()
      .describe('North-south depth in meters (>= 0.5) or "full" for custom roof rectangles.'),
    align: z
      .string()
      .optional()
      .describe('Alignment along the anchor edge ("center", "north", "south", "east", "west").'),
    gap: z.number().optional().describe('Clear gap in meters from the anchor edge/entity (>= 0).'),
    pitch: z
      .number()
      .optional()
      .describe('Roof pitch angle in degrees (0..60). Defaults to 0 (flat) or 30 (sloped).'),
    overhang: z
      .union([
        z.number(),
        z
          .object({
            north: z.number().optional(),
            south: z.number().optional(),
            east: z.number().optional(),
            west: z.number().optional(),
          })
          .passthrough(),
      ])
      .optional()
      .describe(
        'Plan overhang in meters (0..2.0, rounded to 0.05): a single number for all 4 sides, or { north?, south?, east?, west? } (omitted sides default to 0). Defaults to 0.3 (flat) or 0.6 (sloped).',
      ),
    ridge: z
      .enum(ROOF_RIDGES)
      .optional()
      .describe('Ridge axis for gable, shed, or barrel roofs ("east-west" or "north-south").'),
    wall_height: z
      .number()
      .optional()
      .describe('Knee/parapet wall height in meters (0..1.5, rounded to 0.05). Defaults to 0.'),
  })
  .passthrough()

const RECT_ANCHOR_KEYS = ['from', 'north_of', 'south_of', 'east_of', 'west_of', 'at'] as const
const ALL_SCOPE_KEYS = ['cover', 'over', ...RECT_ANCHOR_KEYS] as const
const SIDE_REF_KEYS = ['north_of', 'south_of', 'east_of', 'west_of'] as const
const VALID_ROOF_BSS_KEYS = new Set<string>([
  ...ALL_SCOPE_KEYS,
  'width',
  'depth',
  'align',
  'gap',
  'pitch',
  'overhang',
  'ridge',
  'wall_height',
])

const TOP_LEVEL_DISALLOWED_IN_BSS = new Set<string>(['type', 'system', 'material'])

export type ValidatedRoofBss = {
  bss: RoofBssObject
  scopeKind: 'cover' | 'over' | 'rect'
  defaultsUsed: string[]
}

export function validateAndNormalizeRoofBss(
  rawInput: unknown,
  roofType: AiRoofType,
  options: { allowStripRidge?: boolean } = {},
): { ok: true; value: ValidatedRoofBss } | { ok: false; error: ToolErrorResult } {
  if (rawInput === undefined) {
    const pitch = roofType === 'flat' ? 0 : 30
    const overhang = roofType === 'flat' ? 0.3 : 0.6
    const defaultsUsed = [
      `pitch = ${pitch} deg`,
      `overhang = ${formatNumber(overhang)} m`,
      ...(isRidgeRoofType(roofType) ? ['ridge = east-west'] : []),
    ]
    return {
      ok: true,
      value: {
        scopeKind: 'cover',
        bss: {
          cover: 'floor',
          pitch,
          overhang,
          ...(isRidgeRoofType(roofType) ? { ridge: 'east-west' } : {}),
        },
        defaultsUsed,
      },
    }
  }

  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        'bss must be a JSON object.',
        'Pass a roof bss object (e.g. {"cover":"floor","pitch":30,"overhang":0.6}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (TOP_LEVEL_DISALLOWED_IN_BSS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"${key}" does not belong inside bss.`,
          key === 'material'
            ? 'Remove "material" from bss and call set_material after creating the roof.'
            : `Pass "${key}" as a top-level parameter of create_roof / update_roof instead of inside bss.`,
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(key)) {
      return { ok: false, error: invalidDirectionError(key) }
    }
    if (!VALID_ROOF_BSS_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid roof bss keys: ${[...VALID_ROOF_BSS_KEYS].join(', ')}.`,
        ),
      }
    }
  }

  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawInput)) {
    if (value !== undefined) normalized[key] = value
  }

  // Check scope anchors
  const presentScopes = ALL_SCOPE_KEYS.filter((k) => normalized[k] !== undefined)
  if (presentScopes.length > 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `Conflicting roof scope keys in bss: ${presentScopes.join(', ')}.`,
        'Provide only one scope: cover: "floor", over: "<room>", or one custom rectangle anchor (from / <side>_of / at).',
      ),
    }
  }

  let scopeKind: 'cover' | 'over' | 'rect' = 'cover'
  if (presentScopes.length === 0 || normalized.cover !== undefined) {
    if (normalized.cover !== undefined && normalized.cover !== 'floor') {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Invalid cover value "${String(normalized.cover)}".`,
          'Use cover: "floor", or use over: "<room>" for a single room.',
        ),
      }
    }
    scopeKind = 'cover'
  } else if (normalized.over !== undefined) {
    if (typeof normalized.over !== 'string' || normalized.over.trim().length === 0) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          '"over" must be a non-empty room or light well name.',
          'Pass the name of a room or light well on the target floor.',
        ),
      }
    }
    normalized.over = normalized.over.trim()
    scopeKind = 'over'
  } else {
    scopeKind = 'rect'
  }

  if (scopeKind !== 'rect') {
    for (const rectKey of ['width', 'depth', 'align', 'gap'] as const) {
      if (normalized[rectKey] !== undefined) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `"${rectKey}" can only be used with a custom rectangle anchor (from / <side>_of / at), not with "${scopeKind}".`,
            `Remove "${rectKey}" or use from / <side>_of / at with width and depth.`,
          ),
        }
      }
    }
  }

  // Validate rect placement keys
  let parsedWidth: number | 'full' | undefined
  let parsedDepth: number | 'full' | undefined
  let parsedAlign: RoofAlign | undefined
  let parsedGap: number | undefined
  let parsedFrom: RoofFromEdge | undefined
  let parsedAt: { x: number; z: number } | undefined

  if (scopeKind === 'rect') {
    if (normalized.from !== undefined) {
      if (typeof normalized.from !== 'string') {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            'from must be a lot edge string.',
            'Use one of: "lot north edge", "lot south edge", "lot east edge", "lot west edge".',
          ),
        }
      }
      if (FORBIDDEN_DIRECTION_RE.test(normalized.from)) {
        return { ok: false, error: invalidDirectionError(normalized.from) }
      }
      const lowerFrom = normalized.from.trim().toLowerCase()
      if (!ROOF_FROM_EDGES.includes(lowerFrom as RoofFromEdge)) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `Invalid "from" edge "${normalized.from}".`,
            'Use one of: "lot north edge", "lot south edge", "lot east edge", "lot west edge".',
          ),
        }
      }
      parsedFrom = lowerFrom as RoofFromEdge
    }

    for (const sideKey of SIDE_REF_KEYS) {
      if (normalized[sideKey] !== undefined) {
        if (typeof normalized[sideKey] !== 'string' || normalized[sideKey].trim().length === 0) {
          return {
            ok: false,
            error: toolError(
              'invalid_placement',
              `"${sideKey}" must be a non-empty room or light well name.`,
              `Pass an existing room or light well name for "${sideKey}".`,
            ),
          }
        }
        normalized[sideKey] = normalized[sideKey].trim()
      }
    }

    if (normalized.at !== undefined) {
      if (
        !isPlainObject(normalized.at) ||
        typeof normalized.at.x !== 'number' ||
        typeof normalized.at.z !== 'number' ||
        !Number.isFinite(normalized.at.x) ||
        !Number.isFinite(normalized.at.z)
      ) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            'Invalid "at" coordinates.',
            'Pass at as { x: number, z: number } in meters from the south-west lot corner.',
          ),
        }
      }
      if (normalized.gap !== undefined) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            'gap cannot be combined with "at".',
            'Remove gap when using explicit "at" coordinates.',
          ),
        }
      }
      if (normalized.align !== undefined) {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            'align cannot be combined with "at".',
            'Remove align when using explicit "at" coordinates.',
          ),
        }
      }
      parsedAt = {
        x: roundToGrid(normalized.at.x),
        z: roundToGrid(normalized.at.z),
      }
    }

    // Require width and depth
    for (const dimKey of ['width', 'depth'] as const) {
      const rawDim = normalized[dimKey]
      if (rawDim === undefined) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Missing "${dimKey}" for custom roof rectangle.`,
            `Pass ${dimKey} >= ${formatNumber(ROOF_MIN_SIZE_M)} m or "full".`,
          ),
        }
      }
      let parsed: number | 'full'
      if (typeof rawDim === 'string') {
        if (rawDim.trim().toLowerCase() !== 'full') {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Invalid ${dimKey} "${rawDim}".`,
              `Pass ${dimKey} as a number >= ${formatNumber(ROOF_MIN_SIZE_M)} m or "full".`,
            ),
          }
        }
        parsed = 'full'
      } else if (
        typeof rawDim !== 'number' ||
        !Number.isFinite(rawDim) ||
        rawDim < ROOF_MIN_SIZE_M ||
        rawDim > LOT_MAX_M
      ) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid ${dimKey} (${String(rawDim)} m).`,
            `Pass ${dimKey} between ${formatNumber(ROOF_MIN_SIZE_M)} and ${formatNumber(LOT_MAX_M)} m, or "full".`,
          ),
        }
      } else {
        parsed = roundToGrid(rawDim)
      }
      if (dimKey === 'width') parsedWidth = parsed
      else parsedDepth = parsed
    }

    if (normalized.align !== undefined) {
      if (typeof normalized.align !== 'string') {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid align "${String(normalized.align)}".`,
            'Use one of: "center", "north", "south", "east", "west".',
          ),
        }
      }
      if (FORBIDDEN_DIRECTION_RE.test(normalized.align)) {
        return { ok: false, error: invalidDirectionError(normalized.align) }
      }
      const lowerAlign = normalized.align.trim().toLowerCase()
      if (!ROOF_ALIGNS.includes(lowerAlign as RoofAlign)) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Invalid align "${normalized.align}".`,
            'Use one of: "center", "north", "south", "east", "west".',
          ),
        }
      }
      const isHoriz =
        normalized.north_of !== undefined ||
        normalized.south_of !== undefined ||
        parsedFrom === 'lot north edge' ||
        parsedFrom === 'lot south edge'
      const isVert =
        normalized.east_of !== undefined ||
        normalized.west_of !== undefined ||
        parsedFrom === 'lot east edge' ||
        parsedFrom === 'lot west edge'
      if (isHoriz && lowerAlign !== 'west' && lowerAlign !== 'east' && lowerAlign !== 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `align "${lowerAlign}" is incompatible with north/south placement.`,
            'Use align "west", "east", or "center" along a north/south edge.',
          ),
        }
      }
      if (isVert && lowerAlign !== 'north' && lowerAlign !== 'south' && lowerAlign !== 'center') {
        return {
          ok: false,
          error: toolError(
            'invalid_placement',
            `align "${lowerAlign}" is incompatible with east/west placement.`,
            'Use align "north", "south", or "center" along an east/west edge.',
          ),
        }
      }
      parsedAlign = lowerAlign as RoofAlign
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
            'Pass gap as a non-negative number in meters.',
          ),
        }
      }
      parsedGap = roundToGrid(normalized.gap)
    }
  }

  // Validate roof geometry keys
  const defaultsUsed: string[] = []
  let pitch: number
  if (normalized.pitch !== undefined) {
    if (
      typeof normalized.pitch !== 'number' ||
      !Number.isFinite(normalized.pitch) ||
      normalized.pitch < ROOF_MIN_PITCH_DEG ||
      normalized.pitch > ROOF_MAX_PITCH_DEG
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Pitch (${String(normalized.pitch)} deg) is out of range.`,
          `Pass pitch between ${ROOF_MIN_PITCH_DEG} and ${ROOF_MAX_PITCH_DEG} degrees.`,
        ),
      }
    }
    pitch = roofType === 'flat' ? 0 : Number(normalized.pitch.toFixed(1))
  } else {
    pitch = roofType === 'flat' ? 0 : 30
    defaultsUsed.push(`pitch = ${pitch} deg`)
  }

  let overhang: RoofOverhang
  if (normalized.overhang !== undefined) {
    if (typeof normalized.overhang === 'number') {
      if (
        !Number.isFinite(normalized.overhang) ||
        normalized.overhang < ROOF_MIN_OVERHANG_M ||
        normalized.overhang > ROOF_MAX_OVERHANG_M
      ) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `Overhang (${String(normalized.overhang)} m) is out of range.`,
            `Pass overhang between ${formatNumber(ROOF_MIN_OVERHANG_M)} and ${formatNumber(ROOF_MAX_OVERHANG_M)} m.`,
          ),
        }
      }
      overhang = roundToGrid(normalized.overhang)
    } else if (isPlainObject(normalized.overhang)) {
      const sideKeys = ['north', 'south', 'east', 'west'] as const
      const validSideSet = new Set<string>(sideKeys)
      const entries = Object.entries(normalized.overhang).filter(([, v]) => v !== undefined)
      if (entries.length === 0) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            'Overhang object must specify at least one side (north, south, east, west).',
            'Pass a number (e.g. 0.3) or an object with compass sides (e.g. {"north":0.5,"south":0.5}).',
          ),
        }
      }
      const parsedSides: RoofOverhangSides = { north: 0, south: 0, east: 0, west: 0 }
      for (const [k, v] of entries) {
        if (FORBIDDEN_DIRECTION_RE.test(k)) {
          return { ok: false, error: invalidDirectionError(k) }
        }
        if (!validSideSet.has(k)) {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Unknown overhang side "${k}".`,
              'Use only compass sides: north, south, east, west.',
            ),
          }
        }
        if (
          typeof v !== 'number' ||
          !Number.isFinite(v) ||
          v < ROOF_MIN_OVERHANG_M ||
          v > ROOF_MAX_OVERHANG_M
        ) {
          return {
            ok: false,
            error: toolError(
              'invalid_parameter',
              `Overhang.${k} (${String(v)} m) is out of range.`,
              `Pass overhang.${k} between ${formatNumber(ROOF_MIN_OVERHANG_M)} and ${formatNumber(ROOF_MAX_OVERHANG_M)} m.`,
            ),
          }
        }
        parsedSides[k as keyof RoofOverhangSides] = roundToGrid(v)
      }
      overhang = isUniformOverhang(parsedSides) ? parsedSides.north : parsedSides
    } else {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid overhang (${String(normalized.overhang)}).`,
          'Pass overhang as a number (0..2.0 m) or an object { north?, south?, east?, west? }.',
        ),
      }
    }
  } else {
    overhang = defaultOverhangForType(roofType)
    defaultsUsed.push(`overhang = ${formatNumber(overhang)} m`)
  }

  let ridge: RoofRidge | undefined
  if (normalized.ridge !== undefined) {
    if (typeof normalized.ridge !== 'string') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid ridge "${String(normalized.ridge)}".`,
          'Use "east-west" or "north-south".',
        ),
      }
    }
    if (FORBIDDEN_DIRECTION_RE.test(normalized.ridge)) {
      return { ok: false, error: invalidDirectionError(normalized.ridge) }
    }
    const lowerRidge = normalized.ridge.trim().toLowerCase()
    if (!ROOF_RIDGES.includes(lowerRidge as RoofRidge)) {
      return {
        ok: false,
        error: toolError(
          'invalid_direction',
          `Invalid ridge "${normalized.ridge}".`,
          'Use "east-west" or "north-south".',
        ),
      }
    }
    if (!isRidgeRoofType(roofType)) {
      if (!options.allowStripRidge) {
        return {
          ok: false,
          error: toolError(
            'invalid_parameter',
            `ridge is only supported for gable, shed, or barrel roofs, not "${roofType}".`,
            'Remove "ridge" from bss or change roof type to gable, shed, or barrel.',
          ),
        }
      }
    } else {
      ridge = lowerRidge as RoofRidge
    }
  } else if (isRidgeRoofType(roofType)) {
    ridge = 'east-west'
    defaultsUsed.push('ridge = east-west')
  }

  let wallHeight = 0
  if (normalized.wall_height !== undefined) {
    if (
      typeof normalized.wall_height !== 'number' ||
      !Number.isFinite(normalized.wall_height) ||
      normalized.wall_height < ROOF_MIN_WALL_HEIGHT_M ||
      normalized.wall_height > ROOF_MAX_WALL_HEIGHT_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `wall_height (${String(normalized.wall_height)} m) is out of range.`,
          `Pass wall_height between ${formatNumber(ROOF_MIN_WALL_HEIGHT_M)} and ${formatNumber(ROOF_MAX_WALL_HEIGHT_M)} m.`,
        ),
      }
    }
    wallHeight = roundToGrid(normalized.wall_height)
  }

  const bss: RoofBssObject = {
    ...(scopeKind === 'cover' ? { cover: 'floor' as const } : {}),
    ...(scopeKind === 'over' ? { over: normalized.over as string } : {}),
    ...(parsedFrom ? { from: parsedFrom } : {}),
    ...(normalized.north_of ? { north_of: normalized.north_of as string } : {}),
    ...(normalized.south_of ? { south_of: normalized.south_of as string } : {}),
    ...(normalized.east_of ? { east_of: normalized.east_of as string } : {}),
    ...(normalized.west_of ? { west_of: normalized.west_of as string } : {}),
    ...(parsedAt ? { at: parsedAt } : {}),
    ...(parsedWidth !== undefined ? { width: parsedWidth } : {}),
    ...(parsedDepth !== undefined ? { depth: parsedDepth } : {}),
    ...(parsedAlign ? { align: parsedAlign } : {}),
    ...(parsedGap !== undefined && parsedGap > 0 ? { gap: parsedGap } : {}),
    pitch,
    overhang,
    ...(ridge ? { ridge } : {}),
    ...(wallHeight > 0 ? { wall_height: wallHeight } : {}),
  }

  return {
    ok: true,
    value: { bss, scopeKind, defaultsUsed },
  }
}

type AnchorEntity = {
  id: string
  name: string
  floorId: string | null
  bounds: Rect2D | null
}

function collectAnchorEntities(operations: SceneOperations): AnchorEntity[] {
  const entities: AnchorEntity[] = []
  for (const room of getAllProjectRooms(operations)) {
    entities.push({
      id: room.id,
      name: room.name,
      floorId: room.parentId ?? null,
      bounds: room.polygon.length >= 3 ? polygonBounds(room.polygon) : null,
    })
  }
  for (const lw of getAllLightWells(operations)) {
    if (!lw.name) continue
    entities.push({
      id: lw.id,
      name: lw.name,
      floorId: lw.parentId ?? null,
      bounds: lw.polygon.length >= 3 ? polygonBounds(lw.polygon) : null,
    })
  }
  return entities
}

function findEntityOnFloor(
  entities: readonly AnchorEntity[],
  query: string,
  targetFloor: LevelNode,
  orderedFloors: readonly LevelNode[],
): { ok: true; entity: AnchorEntity } | { ok: false; error: ToolErrorResult } {
  const key = normalizeName(query)
  const onFloor = entities.filter((e) => e.floorId === targetFloor.id)
  const match = onFloor.find((e) => normalizeName(e.name) === key)
  if (match) {
    if (!match.bounds) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"${match.name}" has no valid plan geometry.`,
          'Update or recreate the referenced room or light well first.',
        ),
      }
    }
    return { ok: true, entity: match }
  }

  const elsewhere = entities.find((e) => normalizeName(e.name) === key)
  if (elsewhere) {
    const otherFloor = orderedFloors.find((f) => f.id === elsewhere.floorId)
    return {
      ok: false,
      error: toolError(
        'invalid_placement',
        `"${elsewhere.name}" is on ${otherFloor ? getFloorLabel(otherFloor) : 'another floor'}, not ${getFloorLabel(targetFloor)}.`,
        `Reference a room or light well on ${getFloorLabel(targetFloor)}, or change the floor parameter.`,
      ),
    }
  }

  const names = onFloor.map((e) => e.name)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available targets on ${getFloorLabel(targetFloor)}: ${names.map((n) => `"${n}"`).join(', ')}.`
        : `No rooms or light wells exist on ${getFloorLabel(targetFloor)} yet.`
  return {
    ok: false,
    error: toolError('unknown_name', `No room or light well has the name "${query}".`, fix),
  }
}

export function computeFloorFootprintBounds(
  operations: SceneOperations,
  floorId: LevelNode['id'],
): Rect2D | null {
  const rooms = (operations.findNodes({ type: 'zone', parentId: floorId }) as ZoneNode[]).filter(
    (z) => z.spaceRole === 'room' || z.spaceRole === undefined,
  )
  const walls = (operations.findNodes({ type: 'wall', parentId: floorId }) as WallNode[]).filter(
    (w) => !isRailingWall(w),
  )

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  let hasAny = false

  for (const room of rooms) {
    if (room.polygon.length < 3) continue
    const b = polygonBounds(room.polygon)
    minX = Math.min(minX, b.minX)
    maxX = Math.max(maxX, b.maxX)
    minZ = Math.min(minZ, b.minZ)
    maxZ = Math.max(maxZ, b.maxZ)
    hasAny = true
  }

  for (const wall of walls) {
    const halfT = (wall.thickness ?? 0.1) / 2
    minX = Math.min(minX, Math.min(wall.start[0], wall.end[0]) - halfT)
    maxX = Math.max(maxX, Math.max(wall.start[0], wall.end[0]) + halfT)
    minZ = Math.min(minZ, Math.min(wall.start[1], wall.end[1]) - halfT)
    maxZ = Math.max(maxZ, Math.max(wall.start[1], wall.end[1]) + halfT)
    hasAny = true
  }

  if (!hasAny) return null
  return {
    minX: Number(minX.toFixed(4)),
    maxX: Number(maxX.toFixed(4)),
    minZ: Number(minZ.toFixed(4)),
    maxZ: Number(maxZ.toFixed(4)),
  }
}

function alignAxisSpan(
  spanMin: number,
  spanMax: number,
  size: number,
  align: RoofAlign,
  axis: 'x' | 'z',
): [number, number] {
  if ((axis === 'x' && align === 'east') || (axis === 'z' && align === 'south')) {
    const max = roundToGrid(spanMax)
    return [roundToGrid(max - size), max]
  }
  if (align === 'center') {
    const c = (spanMin + spanMax) / 2
    const min = roundToGrid(c - size / 2)
    return [min, roundToGrid(min + size)]
  }
  const min = roundToGrid(spanMin)
  return [min, roundToGrid(min + size)]
}

export function resolveRoofBssRect(params: {
  bss: RoofBssObject
  operations: SceneOperations
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}):
  | { ok: true; rect: Rect2D; scopeSummary: string; bss: RoofBssObject }
  | { ok: false; error: ToolErrorResult } {
  const { bss, operations, targetFloor, orderedFloors, lotBounds } = params

  if (bss.cover === 'floor') {
    const bounds = computeFloorFootprintBounds(operations, targetFloor.id)
    if (!bounds) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Cannot use cover: "floor" because ${getFloorLabel(targetFloor)} has no rooms or walls yet.`,
          `Create rooms on ${getFloorLabel(targetFloor)} first, or pass custom roof rectangle bounds (from / at + width + depth).`,
        ),
      }
    }
    let rect = bounds
    const oh = bss.overhang
    const zeroWest = oh === 0 || (typeof oh === 'object' && oh.west === 0)
    const zeroEast = oh === 0 || (typeof oh === 'object' && oh.east === 0)
    const zeroNorth = oh === 0 || (typeof oh === 'object' && oh.north === 0)
    const zeroSouth = oh === 0 || (typeof oh === 'object' && oh.south === 0)
    if (zeroWest || zeroEast || zeroNorth || zeroSouth) {
      const clamped: Rect2D = {
        minX: zeroWest ? Math.max(bounds.minX, lotBounds.minX) : bounds.minX,
        maxX: zeroEast ? Math.min(bounds.maxX, lotBounds.maxX) : bounds.maxX,
        minZ: zeroNorth ? Math.max(bounds.minZ, lotBounds.minZ) : bounds.minZ,
        maxZ: zeroSouth ? Math.min(bounds.maxZ, lotBounds.maxZ) : bounds.maxZ,
      }
      if (clamped.maxX > clamped.minX && clamped.maxZ > clamped.minZ) {
        rect = clamped
      }
    }
    return {
      ok: true,
      rect,
      scopeSummary: 'covering floor',
      bss,
    }
  }

  const entities = collectAnchorEntities(operations)

  if (bss.over !== undefined) {
    const resolved = findEntityOnFloor(entities, bss.over, targetFloor, orderedFloors)
    if (!resolved.ok) return resolved
    const normalizedBss: RoofBssObject = { ...bss, over: resolved.entity.name }
    return {
      ok: true,
      rect: resolved.entity.bounds!,
      scopeSummary: `over "${resolved.entity.name}"`,
      bss: normalizedBss,
    }
  }

  const fullMinX = lotBounds.innerMinX
  const fullMaxX = lotBounds.innerMaxX
  const fullMinZ = lotBounds.innerMinZ
  const fullMaxZ = lotBounds.innerMaxZ
  const gap = bss.gap ?? 0

  let minX = 0
  let maxX = 0
  let minZ = 0
  let maxZ = 0
  let scopeSummary = ''
  const nextBss: RoofBssObject = { ...bss }

  if (bss.at !== undefined) {
    minX = roundToGrid(lotBounds.minX + bss.at.x)
    maxX = bss.width === 'full' ? roundToGrid(fullMaxX) : roundToGrid(minX + (bss.width as number))
    maxZ = roundToGrid(lotBounds.maxZ - bss.at.z)
    minZ = bss.depth === 'full' ? roundToGrid(fullMinZ) : roundToGrid(maxZ - (bss.depth as number))
    scopeSummary = `at (${formatNumber(bss.at.x)}, ${formatNumber(bss.at.z)})`
  } else if (bss.from !== undefined) {
    if (bss.from === 'lot north edge' || bss.from === 'lot south edge') {
      const align = bss.align ?? 'west'
      if (bss.width === 'full') {
        minX = roundToGrid(fullMinX)
        maxX = roundToGrid(fullMaxX)
      } else {
        ;[minX, maxX] = alignAxisSpan(fullMinX, fullMaxX, bss.width as number, align, 'x')
      }
      if (bss.from === 'lot south edge') {
        maxZ = gap === 0 ? roundToGrid(fullMaxZ) : roundToGrid(lotBounds.maxZ - gap)
        minZ =
          bss.depth === 'full' ? roundToGrid(fullMinZ) : roundToGrid(maxZ - (bss.depth as number))
      } else {
        minZ = gap === 0 ? roundToGrid(fullMinZ) : roundToGrid(lotBounds.minZ + gap)
        maxZ =
          bss.depth === 'full' ? roundToGrid(fullMaxZ) : roundToGrid(minZ + (bss.depth as number))
      }
    } else {
      const align = bss.align ?? 'north'
      if (bss.depth === 'full') {
        minZ = roundToGrid(fullMinZ)
        maxZ = roundToGrid(fullMaxZ)
      } else {
        ;[minZ, maxZ] = alignAxisSpan(fullMinZ, fullMaxZ, bss.depth as number, align, 'z')
      }
      if (bss.from === 'lot west edge') {
        minX = gap === 0 ? roundToGrid(fullMinX) : roundToGrid(lotBounds.minX + gap)
        maxX =
          bss.width === 'full' ? roundToGrid(fullMaxX) : roundToGrid(minX + (bss.width as number))
      } else {
        maxX = gap === 0 ? roundToGrid(fullMaxX) : roundToGrid(lotBounds.maxX - gap)
        minX =
          bss.width === 'full' ? roundToGrid(fullMinX) : roundToGrid(maxX - (bss.width as number))
      }
    }
    scopeSummary = `from "${bss.from}"${gap > 0 ? ` (gap ${formatNumber(gap)} m)` : ''}`
  } else {
    const sideKey = SIDE_REF_KEYS.find((k) => bss[k] !== undefined)!
    const resolved = findEntityOnFloor(entities, bss[sideKey]!, targetFloor, orderedFloors)
    if (!resolved.ok) return resolved
    nextBss[sideKey] = resolved.entity.name
    const tb = resolved.entity.bounds!

    if (sideKey === 'north_of' || sideKey === 'south_of') {
      const align = bss.align ?? 'west'
      if (bss.width === 'full') {
        minX = roundToGrid(fullMinX)
        maxX = roundToGrid(fullMaxX)
      } else {
        ;[minX, maxX] = alignAxisSpan(tb.minX, tb.maxX, bss.width as number, align, 'x')
      }
      if (sideKey === 'north_of') {
        maxZ = roundToGrid(tb.minZ - gap)
        minZ =
          bss.depth === 'full' ? roundToGrid(fullMinZ) : roundToGrid(maxZ - (bss.depth as number))
      } else {
        minZ = roundToGrid(tb.maxZ + gap)
        maxZ =
          bss.depth === 'full' ? roundToGrid(fullMaxZ) : roundToGrid(minZ + (bss.depth as number))
      }
    } else {
      const align = bss.align ?? 'north'
      if (bss.depth === 'full') {
        minZ = roundToGrid(fullMinZ)
        maxZ = roundToGrid(fullMaxZ)
      } else {
        ;[minZ, maxZ] = alignAxisSpan(tb.minZ, tb.maxZ, bss.depth as number, align, 'z')
      }
      if (sideKey === 'west_of') {
        maxX = roundToGrid(tb.minX - gap)
        minX =
          bss.width === 'full' ? roundToGrid(fullMinX) : roundToGrid(maxX - (bss.width as number))
      } else {
        minX = roundToGrid(tb.maxX + gap)
        maxX =
          bss.width === 'full' ? roundToGrid(fullMaxX) : roundToGrid(minX + (bss.width as number))
      }
    }
    scopeSummary = `${sideKey} "${resolved.entity.name}"`
  }

  const w = roundToGrid(maxX - minX)
  const d = roundToGrid(maxZ - minZ)
  if (w < ROOF_MIN_SIZE_M || d < ROOF_MIN_SIZE_M) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `Resolved roof rectangle (${formatNumber(w)} x ${formatNumber(d)} m) is smaller than ${formatNumber(ROOF_MIN_SIZE_M)} m.`,
        'Adjust width, depth, or gap so both dimensions are at least 0.5 m.',
      ),
    }
  }

  return {
    ok: true,
    rect: { minX, maxX, minZ, maxZ },
    scopeSummary,
    bss: nextBss,
  }
}

function rectsMatch(a: Rect2D, b: Rect2D, tolerance = 0.05): boolean {
  return (
    Math.abs(a.minX - b.minX) <= tolerance &&
    Math.abs(a.maxX - b.maxX) <= tolerance &&
    Math.abs(a.minZ - b.minZ) <= tolerance &&
    Math.abs(a.maxZ - b.maxZ) <= tolerance
  )
}

export type ReconciledRoof = {
  type: AiRoofType
  system: AiRoofSystem
  pitch: number
  overhang: RoofOverhang
  ridge?: RoofRidge
  wallHeight: number
  width: number
  depth: number
  bss: RoofBssObject
  scopeSummary: string
}

/**
 * Reconcile a `RoofNode`'s stored `metadata.bss` with its actual 3D geometry on the scene.
 */
export function reconcileRoofBss(params: {
  roof: RoofNode
  operations: SceneOperations
  coveredFloor: LevelNode | null
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}): ReconciledRoof {
  const { roof, operations, coveredFloor, orderedFloors, lotBounds } = params
  const nodes = operations.getNodes() as Readonly<Record<string, AnyNode>>
  const segments = roof.children
    .map((id) => nodes[id])
    .filter((node): node is RoofSegmentNode => node?.type === 'roof-segment')
  const primary = segments[0]

  const rawType = primary?.roofType ?? 'flat'
  const type: AiRoofType = ROOF_TYPES.includes(rawType as AiRoofType)
    ? (rawType as AiRoofType)
    : 'flat'
  const system: AiRoofSystem = primary?.roofSystem === 'glazed' ? 'glazed' : 'standard'
  const pitch = type === 'flat' ? 0 : primary ? Number(primary.pitch.toFixed(1)) : 30
  const planOverhang = primary
    ? primary.roofType === 'barrel'
      ? roundToGrid(primary.overhang)
      : roundToGrid(primary.overhang * getSegmentSlopeFrame(primary).cosTheta)
    : type === 'flat'
      ? 0.3
      : 0.6
  const wallHeight = primary ? roundToGrid(primary.wallHeight ?? 0) : 0
  const ridge: RoofRidge | undefined = isRidgeRoofType(type)
    ? Math.abs(Math.abs(roof.rotation) - Math.PI / 2) < 0.1
      ? 'north-south'
      : 'east-west'
    : undefined

  const bounds = getRoofWorldBounds(roof, nodes)
  const actualRect: Rect2D = bounds?.coreBounds ?? {
    minX: roof.position[0] - 0.5,
    maxX: roof.position[0] + 0.5,
    minZ: roof.position[2] - 0.5,
    maxZ: roof.position[2] + 0.5,
  }
  const actualW = roundToGrid(actualRect.maxX - actualRect.minX)
  const actualD = roundToGrid(actualRect.maxZ - actualRect.minZ)

  const rawBss = roof.metadata?.bss
  if (isPlainObject(rawBss) && coveredFloor) {
    const validated = validateAndNormalizeRoofBss(rawBss, type, { allowStripRidge: true })
    if (validated.ok) {
      const resolved = resolveRoofBssRect({
        bss: validated.value.bss,
        operations,
        targetFloor: coveredFloor,
        orderedFloors,
        lotBounds,
      })
      if (resolved.ok) {
        const storedOverhang = validated.value.bss.overhang
        const isPerSide = typeof storedOverhang === 'object' && storedOverhang !== null
        const expectedRect =
          isPerSide && type === 'flat'
            ? expandRectByOverhang(resolved.rect, storedOverhang)
            : resolved.rect
        if (validated.value.bss.cover === 'floor' || rectsMatch(actualRect, expectedRect, 0.15)) {
          const reconciledOverhang: RoofOverhang = isPerSide ? storedOverhang : planOverhang
          const reconciledBss: RoofBssObject = {
            ...resolved.bss,
            pitch,
            overhang: reconciledOverhang,
            ...(ridge ? { ridge } : {}),
            ...(wallHeight > 0 ? { wall_height: wallHeight } : {}),
          }
          return {
            type,
            system,
            pitch,
            overhang: reconciledOverhang,
            ...(ridge ? { ridge } : {}),
            wallHeight,
            width: actualW,
            depth: actualD,
            bss: reconciledBss,
            scopeSummary: resolved.scopeSummary,
          }
        }
      }
    }
  }

  const atX = roundToGrid(actualRect.minX - lotBounds.minX)
  const atZ = roundToGrid(lotBounds.maxZ - actualRect.maxZ)
  const fallbackBss: RoofBssObject = {
    at: { x: atX, z: atZ },
    width: actualW,
    depth: actualD,
    pitch,
    overhang: planOverhang,
    ...(ridge ? { ridge } : {}),
    ...(wallHeight > 0 ? { wall_height: wallHeight } : {}),
  }

  return {
    type,
    system,
    pitch,
    overhang: planOverhang,
    ...(ridge ? { ridge } : {}),
    wallHeight,
    width: actualW,
    depth: actualD,
    bss: fallbackBss,
    scopeSummary: `at (${formatNumber(atX)}, ${formatNumber(atZ)})`,
  }
}
