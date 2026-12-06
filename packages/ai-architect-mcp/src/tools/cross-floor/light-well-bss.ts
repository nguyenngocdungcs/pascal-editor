import type { FloorOpeningNode, LevelNode } from '@pascal-app/core/schema'
import { z } from 'zod'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { formatNumber, LIGHT_WELL_MIN_SIZE_M, LOT_MAX_M, roundToGrid } from '../../helpers/units'
import { isPlainObject, type LotBounds, polygonBounds, type Rect2D } from '../rooms/bss'
import {
  CROSS_FLOOR_ANCHOR_KEYS,
  type CrossFloorAlign,
  type CrossFloorFromEdge,
  FORBIDDEN_DIRECTION_RE,
  invalidDirectionError,
  type NamedProjectEntity,
  resolveCrossFloorAnchor,
  resolveCrossFloorRect,
  validateCommonAnchorAndAlign,
  validateResolvedRectMinSize,
} from './placement'

export type LightWellSize = number | 'full'

export type LightWellBssObject = {
  width?: LightWellSize
  depth?: LightWellSize
  in?: string
  north_of?: string
  south_of?: string
  east_of?: string
  west_of?: string
  from?: CrossFloorFromEdge
  above?: string
  align?: CrossFloorAlign
  gap?: number
}

export const LightWellBssInputSchema = z
  .object({
    width: z
      .union([z.number(), z.literal('full')])
      .optional()
      .describe(
        'East-west width in meters (>= 0.6, rounded to 0.05) or "full". Optional when using "above".',
      ),
    depth: z
      .union([z.number(), z.literal('full')])
      .optional()
      .describe(
        'North-south depth in meters (>= 0.6, rounded to 0.05) or "full". Optional when using "above".',
      ),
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
        'Align above a light well, stair, or room on the floor below (inherits width and depth when omitted).',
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
  })
  .passthrough()

const VALID_LIGHT_WELL_BSS_KEYS = new Set<string>([
  'width',
  'depth',
  ...CROSS_FLOOR_ANCHOR_KEYS,
  'align',
  'gap',
])

export type LightWellPreValidation = {
  raw: Record<string, unknown>
  width?: LightWellSize
  depth?: LightWellSize
  align?: CrossFloorAlign
  gap?: number
}

export function preValidateLightWellBss(
  rawInput: unknown,
): { ok: true; data: LightWellPreValidation } | { ok: false; error: ToolErrorResult } {
  if (!isPlainObject(rawInput)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        'bss must be a JSON object.',
        'Pass a bss object with size and placement keys (e.g. {"width":1.5,"depth":2,"north_of":"Stair 1"}).',
      ),
    }
  }

  for (const key of Object.keys(rawInput)) {
    if (FORBIDDEN_DIRECTION_RE.test(key)) {
      return { ok: false, error: invalidDirectionError(key) }
    }
    if (!VALID_LIGHT_WELL_BSS_KEYS.has(key)) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Unknown bss key "${key}".`,
          `Use only valid light well bss keys: ${[...VALID_LIGHT_WELL_BSS_KEYS].join(', ')}.`,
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

  const requiresDimensions = normalized.above === undefined
  let width: LightWellSize | undefined
  let depth: LightWellSize | undefined

  for (const dimKey of ['width', 'depth'] as const) {
    const rawDim = normalized[dimKey]
    if (rawDim === undefined) {
      if (requiresDimensions) {
        return {
          ok: false,
          error: toolError(
            'invalid_size',
            `Missing "${dimKey}" in light well bss.`,
            `Pass ${dimKey} >= ${formatNumber(LIGHT_WELL_MIN_SIZE_M)} m or "full".`,
          ),
        }
      }
      continue
    }
    let parsedDim: LightWellSize
    if (typeof rawDim === 'string') {
      if (rawDim.trim().toLowerCase() !== 'full') {
        return {
          ok: false,
          error: toolError(
            'invalid_size',
            `Invalid ${dimKey} "${rawDim}".`,
            `Pass ${dimKey} as a number >= ${formatNumber(LIGHT_WELL_MIN_SIZE_M)} m or "full".`,
          ),
        }
      }
      parsedDim = 'full'
    } else if (
      typeof rawDim !== 'number' ||
      !Number.isFinite(rawDim) ||
      rawDim < LIGHT_WELL_MIN_SIZE_M ||
      rawDim > LOT_MAX_M
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Light well ${dimKey} (${String(rawDim)} m) must be between ${formatNumber(LIGHT_WELL_MIN_SIZE_M)} and ${formatNumber(LOT_MAX_M)} m.`,
          `Pass ${dimKey} >= ${formatNumber(LIGHT_WELL_MIN_SIZE_M)} m or "full".`,
        ),
      }
    } else {
      parsedDim = roundToGrid(rawDim)
    }
    if (dimKey === 'width') width = parsedDim
    else depth = parsedDim
  }

  return {
    ok: true,
    data: {
      raw: normalized,
      width,
      depth,
      align: normalized.align as CrossFloorAlign | undefined,
      gap: typeof normalized.gap === 'number' ? normalized.gap : undefined,
    },
  }
}

export type ResolvedLightWellPlan = {
  bss: LightWellBssObject
  rect: Rect2D
  width: number
  depth: number
  anchorSummary: string
  defaultsUsed: string[]
}

export function resolveLightWellBssAndPlacement(params: {
  pre: LightWellPreValidation
  lotBounds: LotBounds
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  allEntities: readonly NamedProjectEntity[]
}): { ok: true; plan: ResolvedLightWellPlan } | { ok: false; error: ToolErrorResult } {
  const { pre, lotBounds, targetFloor, orderedFloors, allEntities } = params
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
  let resolvedWidthInput: LightWellSize | undefined = pre.width
  let resolvedDepthInput: LightWellSize | undefined = pre.depth

  if (anchor.kind === 'above') {
    const belowBounds = anchor.belowEntity?.bounds
    if (!belowBounds) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `"${anchor.belowEntity?.name ?? pre.raw.above}" has no valid bounds to align above.`,
          'Recreate or update the object below first.',
        ),
      }
    }
    if (resolvedWidthInput === undefined) {
      resolvedWidthInput = roundToGrid(belowBounds.maxX - belowBounds.minX)
    }
    if (resolvedDepthInput === undefined) {
      resolvedDepthInput = roundToGrid(belowBounds.maxZ - belowBounds.minZ)
    }
  }

  const rectRes = resolveCrossFloorRect({
    anchor,
    width: resolvedWidthInput!,
    depth: resolvedDepthInput!,
    fromEdge: pre.raw.from as CrossFloorFromEdge | undefined,
    align: pre.align,
    gap: pre.gap ?? 0,
    lotBounds,
  })
  if (!rectRes.ok) return rectRes

  const minSizeRes = validateResolvedRectMinSize(rectRes.rect, LIGHT_WELL_MIN_SIZE_M, 'light well')
  if (!minSizeRes.ok) return minSizeRes

  const defaultsUsed: string[] = []
  if (pre.align === undefined && rectRes.appliedAlign !== undefined) {
    defaultsUsed.push(`align = ${rectRes.appliedAlign}`)
  }

  const normalizedBss: LightWellBssObject = {
    ...(resolvedWidthInput !== undefined ? { width: resolvedWidthInput } : {}),
    ...(resolvedDepthInput !== undefined ? { depth: resolvedDepthInput } : {}),
    ...(anchor.kind === 'in' ? { in: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'north_of' ? { north_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'south_of' ? { south_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'east_of' ? { east_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'west_of' ? { west_of: anchor.targetEntity!.name } : {}),
    ...(anchor.kind === 'from' ? { from: pre.raw.from as CrossFloorFromEdge } : {}),
    ...(anchor.kind === 'above' ? { above: anchor.belowEntity!.name } : {}),
    ...(rectRes.appliedAlign !== undefined ? { align: rectRes.appliedAlign } : {}),
    ...(pre.gap !== undefined && pre.gap > 0 ? { gap: pre.gap } : {}),
  }

  let anchorSummary = ''
  if (anchor.kind === 'in') anchorSummary = `in "${anchor.targetEntity!.name}"`
  else if (anchor.kind === 'north_of') anchorSummary = `north_of "${anchor.targetEntity!.name}"`
  else if (anchor.kind === 'south_of') anchorSummary = `south_of "${anchor.targetEntity!.name}"`
  else if (anchor.kind === 'east_of') anchorSummary = `east_of "${anchor.targetEntity!.name}"`
  else if (anchor.kind === 'west_of') anchorSummary = `west_of "${anchor.targetEntity!.name}"`
  else if (anchor.kind === 'from') anchorSummary = `from "${String(pre.raw.from)}"`
  else anchorSummary = `above "${anchor.belowEntity!.name}"`

  return {
    ok: true,
    plan: {
      bss: normalizedBss,
      rect: rectRes.rect,
      width: minSizeRes.width,
      depth: minSizeRes.depth,
      anchorSummary,
      defaultsUsed,
    },
  }
}

export function reconcileLightWellBss(lw: FloorOpeningNode): {
  bss: LightWellBssObject
  width: number
  depth: number
} {
  const bounds = polygonBounds(lw.polygon)
  const actualW = roundToGrid(bounds.maxX - bounds.minX)
  const actualD = roundToGrid(bounds.maxZ - bounds.minZ)
  const rawBss = lw.metadata?.bss
  const pre = isPlainObject(rawBss) ? preValidateLightWellBss(rawBss) : null

  if (!pre?.ok) {
    return {
      bss: { width: actualW, depth: actualD },
      width: actualW,
      depth: actualD,
    }
  }

  const bss: LightWellBssObject = {
    width: pre.data.width === 'full' ? 'full' : actualW,
    depth: pre.data.depth === 'full' ? 'full' : actualD,
    ...(typeof pre.data.raw.in === 'string' ? { in: pre.data.raw.in } : {}),
    ...(typeof pre.data.raw.north_of === 'string' ? { north_of: pre.data.raw.north_of } : {}),
    ...(typeof pre.data.raw.south_of === 'string' ? { south_of: pre.data.raw.south_of } : {}),
    ...(typeof pre.data.raw.east_of === 'string' ? { east_of: pre.data.raw.east_of } : {}),
    ...(typeof pre.data.raw.west_of === 'string' ? { west_of: pre.data.raw.west_of } : {}),
    ...(typeof pre.data.raw.from === 'string'
      ? { from: pre.data.raw.from as CrossFloorFromEdge }
      : {}),
    ...(typeof pre.data.raw.above === 'string' ? { above: pre.data.raw.above } : {}),
    ...(pre.data.align !== undefined ? { align: pre.data.align } : {}),
    ...(pre.data.gap !== undefined && pre.data.gap > 0 ? { gap: pre.data.gap } : {}),
  }

  return { bss, width: actualW, depth: actualD }
}
