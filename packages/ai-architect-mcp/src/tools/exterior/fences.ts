import type { McpServer } from '@modelcontextprotocol/server'
import { addFence, addWall } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  type AnyNodeId,
  FenceGateNode,
  type FenceNode,
  type WallNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, formatWarningsLine } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorLabel,
  getOrderedFloors,
  noActiveProjectError,
  resolveFloorTarget,
  saveDraftOrRollback,
  unknownFloorError,
} from '../floors/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { isPlainObject } from '../rooms/bss'
import { applyAgentOp, readLotBoundsForRooms, runScopedHistoryStep } from '../rooms/helpers'
import {
  type AiFenceBase,
  type AiFenceStyle,
  ALL_FENCE_STYLES,
  defaultFenceStyleForFloor,
  FENCE_BASES,
  FenceBssInputSchema,
  type FenceBssObject,
  isRailingFenceStyle,
  isWallBackedFenceStyle,
  isWallFenceStyle,
  type ResolvedFencePlacement,
  reconcileFenceBss,
  resolveFencePlacement,
  validateAndNormalizeFenceBss,
} from './fence-bss'
import {
  type FenceEntry,
  findExteriorDuplicateName,
  generateDefaultExteriorName,
  getAllFences,
  sanitizePascalIds,
  suggestUniqueExteriorName,
  validateExteriorName,
} from './helpers'

export type CreateFenceInput = {
  name?: string
  floor?: FloorTarget
  style?: AiFenceStyle
  base?: AiFenceBase
  bss: FenceBssObject | Record<string, unknown>
}

export type UpdateFenceInput = {
  name: string
  new_name?: string
  style?: AiFenceStyle
  base?: AiFenceBase
  bss?: FenceBssObject | Record<string, unknown>
}

export type RemoveFenceInput = {
  name: string
}

export type ListFencesInput = {
  floor?: FloorTarget
}

function findFenceByName(entries: readonly FenceEntry[], rawName: string): FenceEntry | undefined {
  const key = normalizeName(rawName)
  return entries.find(
    (entry) => typeof entry.node.name === 'string' && normalizeName(entry.node.name) === key,
  )
}

function unknownFenceError(entries: readonly FenceEntry[], query: string): ToolErrorResult {
  const names = entries
    .map((e) => e.node.name)
    .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available fences & railings: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No fences or railings exist yet. Call create_fence first.'
  return toolError('unknown_name', `No fence or railing has the name "${query}".`, fix)
}

type PreservedFenceAppearance = {
  fromKind: 'fence' | 'railing' | 'wall'
  slots?: Record<string, string>
  material?: unknown
  materialPreset?: string
}

function extractPreservedAppearance(entry: FenceEntry): PreservedFenceAppearance {
  return {
    fromKind: entry.kind,
    ...(entry.node.slots ? { slots: { ...entry.node.slots } } : {}),
    ...(entry.node.material !== undefined ? { material: entry.node.material } : {}),
    ...(entry.node.materialPreset !== undefined
      ? { materialPreset: entry.node.materialPreset }
      : {}),
  }
}

function mapSlotsForTargetKind(
  preserved: PreservedFenceAppearance | undefined,
  toKind: 'fence' | 'railing' | 'wall',
): Record<string, string> | undefined {
  if (!preserved?.slots) return undefined
  if (preserved.fromKind === toKind) {
    return { ...preserved.slots }
  }
  if (toKind === 'wall' || preserved.fromKind === 'wall') {
    return undefined
  }
  const mapped: Record<string, string> = {}
  if (toKind === 'railing') {
    const frameRef = preserved.slots.posts ?? preserved.slots.rail
    if (frameRef) mapped['railing-frame'] = frameRef
    if (preserved.slots.infill) mapped['railing-infill'] = preserved.slots.infill
  } else {
    const frameRef = preserved.slots['railing-frame']
    if (frameRef) {
      mapped.posts = frameRef
      mapped.rail = frameRef
    }
    if (preserved.slots['railing-infill']) {
      mapped.infill = preserved.slots['railing-infill']
    }
  }
  return Object.keys(mapped).length > 0 ? mapped : undefined
}

function createFenceOrRailingNode(params: {
  operations: SceneOperations
  fenceName: string
  floorId: AnyNodeId
  style: AiFenceStyle
  base?: AiFenceBase
  placement: ResolvedFencePlacement
  preserved?: PreservedFenceAppearance
}): AnyNodeId {
  const { operations, fenceName, floorId, style, base, placement, preserved } = params

  if (isWallFenceStyle(style)) {
    const res = applyAgentOp(
      operations,
      addWall,
      {
        levelId: floorId,
        start: placement.start,
        end: placement.end,
        height: placement.height,
        thickness: 0.2,
      },
      floorId,
    )
    const wallId = res.wallId as AnyNodeId
    const wall = operations.getNode(wallId) as WallNode | null
    const mappedSlots = mapSlotsForTargetKind(preserved, 'wall')
    operations.updateNode(wallId, {
      name: fenceName,
      ...(mappedSlots ? { slots: mappedSlots } : {}),
      ...(preserved?.material !== undefined
        ? { material: preserved.material as WallNode['material'] }
        : {}),
      ...(preserved?.materialPreset !== undefined
        ? { materialPreset: preserved.materialPreset }
        : {}),
      metadata: {
        ...(wall?.metadata ?? {}),
        aiArchitectKind: 'fence',
        bss: placement.bss,
      },
    })
    return wallId
  }

  if (isRailingFenceStyle(style)) {
    const res = applyAgentOp(
      operations,
      addWall,
      {
        levelId: floorId,
        start: placement.start,
        end: placement.end,
        wallType: 'railing',
        railing: { style },
        height: placement.height,
      },
      floorId,
    )
    const wallId = res.wallId as AnyNodeId
    const wall = operations.getNode(wallId) as WallNode | null
    const mappedSlots = mapSlotsForTargetKind(preserved, 'railing')
    operations.updateNode(wallId, {
      name: fenceName,
      ...(mappedSlots ? { slots: mappedSlots } : {}),
      ...(preserved?.material !== undefined
        ? { material: preserved.material as WallNode['material'] }
        : {}),
      ...(preserved?.materialPreset !== undefined
        ? { materialPreset: preserved.materialPreset }
        : {}),
      metadata: {
        ...(wall?.metadata ?? {}),
        aiArchitectKind: 'fence',
        bss: placement.bss,
      },
    })
    return wallId
  }

  const res = applyAgentOp(
    operations,
    addFence,
    {
      levelId: floorId,
      points: [placement.start, placement.end],
      style,
      baseStyle: base ?? 'grounded',
      height: placement.height,
    },
    floorId,
  )
  const fenceIds = res.fenceIds as AnyNodeId[]
  const fenceId = fenceIds[0]!
  const fence = operations.getNode(fenceId) as FenceNode | null
  const mappedSlots = mapSlotsForTargetKind(preserved, 'fence')
  operations.updateNode(fenceId, {
    name: fenceName,
    ...(mappedSlots ? { slots: mappedSlots } : {}),
    ...(preserved?.material !== undefined
      ? { material: preserved.material as FenceNode['material'] }
      : {}),
    ...(preserved?.materialPreset !== undefined
      ? { materialPreset: preserved.materialPreset }
      : {}),
    metadata: {
      ...(fence?.metadata ?? {}),
      bss: placement.bss,
    },
  })

  if (placement.gatePlan) {
    const gateNode = FenceGateNode.parse({
      parentId: fenceId,
      center: placement.gatePlan.center,
      width: placement.gatePlan.width,
      leafType: placement.gatePlan.leafType,
      matchFenceStyle: true,
      matchFenceHeight: true,
    })
    operations.createNode(gateNode, fenceId)
  }

  return fenceId
}

export async function handleCreateFence(
  operations: SceneOperations,
  input: CreateFenceInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const floorTarget: FloorTarget = input.floor ?? 0
  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = resolveFloorTarget(orderedFloors, floorTarget)
  if (!targetFloor) {
    return unknownFloorError(orderedFloors, floorTarget)
  }

  const rawStyle = input.style ?? defaultFenceStyleForFloor(targetFloor)
  if (typeof rawStyle !== 'string' || !ALL_FENCE_STYLES.includes(rawStyle as AiFenceStyle)) {
    return toolError(
      'invalid_parameter',
      `Invalid fence style "${String(input.style)}".`,
      `Use one of: ${ALL_FENCE_STYLES.join(', ')}.`,
    )
  }
  const style = rawStyle as AiFenceStyle

  let base: AiFenceBase | undefined
  if (isWallBackedFenceStyle(style)) {
    if (input.base !== undefined) {
      return toolError(
        'invalid_parameter',
        `"base" is not supported for style "${style}".`,
        'Omit "base" for glass/metal railings or solid "wall" fences, or choose a fence style (privacy, slat, horizontal, guard, rail, picket).',
      )
    }
  } else {
    const rawBase = input.base ?? 'grounded'
    if (typeof rawBase !== 'string' || !FENCE_BASES.includes(rawBase as AiFenceBase)) {
      return toolError(
        'invalid_parameter',
        `Invalid fence base "${String(input.base)}".`,
        `Use one of: ${FENCE_BASES.join(', ')}.`,
      )
    }
    base = rawBase as AiFenceBase
  }

  let fenceName: string
  if (input.name !== undefined) {
    const validatedName = validateExteriorName(input.name, 'Fence')
    if (!validatedName.ok) return validatedName.error
    fenceName = validatedName.name
    const dup = findExteriorDuplicateName(operations, fenceName)
    if (dup) {
      const suggested = suggestUniqueExteriorName(operations, fenceName)
      return toolError(
        'duplicate_name',
        `A ${dup.kind} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  } else {
    fenceName = generateDefaultExteriorName(operations, 'Fence')
  }

  const bssCheck = validateAndNormalizeFenceBss(input.bss, style, targetFloor)
  if (!bssCheck.ok) return bssCheck.error

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveFencePlacement({
    validated: bssCheck.value,
    operations,
    targetFloor,
    orderedFloors,
    lotBounds,
  })
  if (!resolved.ok) return resolved.error

  const placement = resolved.value
  const defaultsUsed: string[] = []
  if (input.name === undefined) defaultsUsed.push(`name = "${fenceName}"`)
  if (input.floor === undefined) defaultsUsed.push('floor = 0')
  if (input.style === undefined) defaultsUsed.push(`style = ${style}`)
  if (!isWallBackedFenceStyle(style) && input.base === undefined) {
    defaultsUsed.push(`base = ${base}`)
  }
  defaultsUsed.push(...bssCheck.value.defaultsUsed)

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      createFenceOrRailingNode({
        operations,
        fenceName,
        floorId: targetFloor.id,
        style,
        base,
        placement,
      })
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return toolError(
        'invalid_placement',
        sanitizePascalIds(error.message),
        'Adjust fence placement or length and try again.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_fence', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const stylePart = isWallBackedFenceStyle(style) ? `(${style})` : `(${style}, base: ${base})`
  const gatePart = placement.gatePlan
    ? `, with ${placement.gatePlan.leafType} gate (${formatNumber(placement.gatePlan.width)} m)`
    : ''
  const lines = [
    `Created fence "${fenceName}" ${stylePart} on ${getFloorLabel(targetFloor)}: length ${formatNumber(placement.length)} m, height ${formatNumber(placement.height)} m, ${placement.locationSummary}${gatePart}.`,
    `BSS: ${JSON.stringify(placement.bss)}`,
  ]
  if (defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export async function handleUpdateFence(
  operations: SceneOperations,
  input: UpdateFenceInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allFences = getAllFences(operations)
  const existing = findFenceByName(allFences, input.name)
  if (!existing) {
    return unknownFenceError(allFences, input.name)
  }

  const hasNewName = input.new_name !== undefined
  const hasStyle = input.style !== undefined
  const hasBase = input.base !== undefined
  const hasBss = input.bss !== undefined

  if (!hasNewName && !hasStyle && !hasBase && !hasBss) {
    return toolError(
      'nothing_to_update',
      'No update parameters were provided.',
      'Pass new_name, style, base, and/or bss.',
    )
  }
  if (
    hasBss &&
    isPlainObject(input.bss) &&
    Object.keys(input.bss).length === 0 &&
    !hasNewName &&
    !hasStyle &&
    !hasBase
  ) {
    return toolError(
      'nothing_to_update',
      'bss object is empty and no other update parameters were provided.',
      'Pass new_name, style, base, and/or bss keys.',
    )
  }

  const existingName = existing.node.name ?? 'Fence'
  let nextName = existingName
  if (hasNewName) {
    const validatedName = validateExteriorName(input.new_name!, 'Fence')
    if (!validatedName.ok) return validatedName.error
    nextName = validatedName.name
    if (normalizeName(nextName) !== normalizeName(existingName)) {
      const dup = findExteriorDuplicateName(operations, nextName, existing.node.id)
      if (dup) {
        const suggested = suggestUniqueExteriorName(operations, nextName, existing.node.id)
        return toolError(
          'duplicate_name',
          `A ${dup.kind} named "${dup.name}" already exists in this project.`,
          `Choose a unique name, such as "${suggested}".`,
        )
      }
    }
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = orderedFloors.find((f) => f.id === existing.node.parentId)
  if (!targetFloor) {
    return toolError(
      'unknown_floor',
      `Fence "${existingName}" is not attached to a valid floor.`,
      'Check the project floor structure.',
    )
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const reconciled = reconcileFenceBss({
    entry: existing,
    operations,
    targetFloor,
    orderedFloors,
    lotBounds,
  })

  const rawNextStyle = hasStyle ? input.style : reconciled.style
  if (
    typeof rawNextStyle !== 'string' ||
    !ALL_FENCE_STYLES.includes(rawNextStyle as AiFenceStyle)
  ) {
    return toolError(
      'invalid_parameter',
      `Invalid fence style "${String(input.style)}".`,
      `Use one of: ${ALL_FENCE_STYLES.join(', ')}.`,
    )
  }
  const nextStyle = rawNextStyle as AiFenceStyle

  let nextBase: AiFenceBase | undefined
  if (isWallBackedFenceStyle(nextStyle)) {
    if (hasBase) {
      return toolError(
        'invalid_parameter',
        `"base" is not supported for style "${nextStyle}".`,
        'Omit "base" when switching to glass, metal, or wall style.',
      )
    }
  } else {
    const rawNextBase = hasBase ? input.base : (reconciled.base ?? 'grounded')
    if (typeof rawNextBase !== 'string' || !FENCE_BASES.includes(rawNextBase as AiFenceBase)) {
      return toolError(
        'invalid_parameter',
        `Invalid fence base "${String(input.base)}".`,
        `Use one of: ${FENCE_BASES.join(', ')}.`,
      )
    }
    nextBase = rawNextBase as AiFenceBase
  }

  const rawNextBss = hasBss ? input.bss : reconciled.bss
  const bssCheck = validateAndNormalizeFenceBss(rawNextBss, nextStyle, targetFloor, {
    allowStripGate: !hasBss,
  })
  if (!bssCheck.ok) return bssCheck.error

  const resolved = resolveFencePlacement({
    validated: bssCheck.value,
    operations,
    targetFloor,
    orderedFloors,
    lotBounds,
  })
  if (!resolved.ok) return resolved.error

  const placement = resolved.value
  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      if (!hasStyle && !hasBase && !hasBss) {
        operations.updateNode(existing.node.id, { name: nextName })
        return
      }

      const preserved = extractPreservedAppearance(existing)
      operations.deleteNode(existing.node.id, true)
      createFenceOrRailingNode({
        operations,
        fenceName: nextName,
        floorId: targetFloor.id,
        style: nextStyle,
        base: nextBase,
        placement,
        preserved,
      })
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return toolError(
        'invalid_placement',
        sanitizePascalIds(error.message),
        'Adjust the updated fence parameters and try again.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_fence', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const nameChangePart =
    hasNewName && normalizeName(nextName) !== normalizeName(existingName)
      ? `"${existingName}" -> "${nextName}"`
      : `"${nextName}"`
  const stylePart = isWallBackedFenceStyle(nextStyle)
    ? `(${nextStyle})`
    : `(${nextStyle}, base: ${nextBase})`
  const gatePart = placement.gatePlan
    ? `, with ${placement.gatePlan.leafType} gate (${formatNumber(placement.gatePlan.width)} m)`
    : ''

  return toolSuccess(
    [
      `Updated fence ${nameChangePart} ${stylePart} on ${getFloorLabel(targetFloor)}: length ${formatNumber(placement.length)} m, height ${formatNumber(placement.height)} m, ${placement.locationSummary}${gatePart}.`,
      `BSS: ${JSON.stringify(placement.bss)}`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export async function handleRemoveFence(
  operations: SceneOperations,
  input: RemoveFenceInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allFences = getAllFences(operations)
  const target = findFenceByName(allFences, input.name)
  if (!target) {
    return unknownFenceError(allFences, input.name)
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = orderedFloors.find((f) => f.id === target.node.parentId)
  const floorLabel = targetFloor ? getFloorLabel(targetFloor) : 'floor 0'

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  runScopedHistoryStep(operations, () => {
    operations.deleteNode(target.node.id, true)
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_fence', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  return toolSuccess(
    [
      `Removed fence "${target.node.name}" from ${floorLabel}.`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export async function handleListFences(
  operations: SceneOperations,
  input: ListFencesInput = {},
): Promise<ToolResult> {
  const active = operations.getActiveScene()
  if (!active) {
    return noActiveProjectError()
  }

  const orderedFloors = getOrderedFloors(operations)
  let filterFloorId: string | undefined
  if (input.floor !== undefined) {
    const resolvedFloor = resolveFloorTarget(orderedFloors, input.floor)
    if (!resolvedFloor) {
      return unknownFloorError(orderedFloors, input.floor)
    }
    filterFloorId = resolvedFloor.id
  }

  const allFences = getAllFences(operations)
    .filter((entry) => !filterFloorId || entry.node.parentId === filterFloorId)
    .sort((a, b) => (a.node.name ?? '').localeCompare(b.node.name ?? ''))

  if (allFences.length === 0) {
    const scope =
      input.floor !== undefined
        ? ` on ${input.floor === 'roof' ? 'roof floor' : `floor ${input.floor}`}`
        : ''
    return toolSuccess(
      `No fences or railings in "${active.name}"${scope} yet. Call create_fence to add one.`,
    )
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const floorById = new Map<string, (typeof orderedFloors)[number]>(
    orderedFloors.map((f) => [f.id, f]),
  )
  const lines = [
    `${allFences.length} ${allFences.length === 1 ? 'fence' : 'fences'} in "${active.name}":`,
  ]

  for (const entry of allFences) {
    const floor = entry.node.parentId ? floorById.get(entry.node.parentId) : undefined
    const floorLabel = floor ? getFloorLabel(floor) : 'floor 0'
    const fallbackFloor = floor ?? orderedFloors[0]!
    const reconciled = reconcileFenceBss({
      entry,
      operations,
      targetFloor: fallbackFloor,
      orderedFloors,
      lotBounds,
    })
    const stylePart = reconciled.base
      ? `${reconciled.style}, base: ${reconciled.base}`
      : reconciled.style
    const gatePart = reconciled.gateSummary ? `, ${reconciled.gateSummary}` : ''
    lines.push(
      `- "${entry.node.name}" (${stylePart}) on ${floorLabel}: length ${formatNumber(reconciled.length)} m, height ${formatNumber(reconciled.height)} m${gatePart}`,
    )
    lines.push(`  bss: ${JSON.stringify(reconciled.bss)}`)
  }

  return toolSuccess(lines.join('\n'))
}

export function registerFenceTools(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_fence',
    {
      title: 'Create fence or railing',
      description:
        'Create a fence segment (optionally with a gate), a glass/metal balcony railing, or a solid masonry boundary wall (style: "wall") using FenceBssObject.',
      inputSchema: z.object({
        name: z
          .string()
          .optional()
          .describe('Optional unique fence/railing name. Defaults to "Fence <n>".'),
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Target floor index or "roof". Defaults to 0.'),
        style: z
          .enum(ALL_FENCE_STYLES)
          .optional()
          .describe(
            'Fence/railing style: privacy, slat, horizontal, guard, rail, picket, glass, metal, or wall (solid masonry boundary wall). Defaults to "slat" on floor 0, "glass" on upper/roof floors.',
          ),
        base: z
          .enum(FENCE_BASES)
          .optional()
          .describe(
            'Fence base style (grounded, floating, raised). Defaults to "grounded". Not supported for glass/metal.',
          ),
        bss: FenceBssInputSchema.describe(
          'Fence/railing location and sizing BSS (on or from_point/to_point, length, align, offset, height, gate).',
        ),
      }),
    },
    async (args) => handleCreateFence(operations, args),
  )

  server.registerTool(
    'update_fence',
    {
      title: 'Update fence or railing',
      description:
        'Rename a fence/railing, change its style/base (including switching between FenceNode and glass/metal railing), or replace its full BSS (PUT).',
      inputSchema: z.object({
        name: z.string().describe('Existing fence/railing name (case-insensitive).'),
        new_name: z.string().optional().describe('Optional new unique name.'),
        style: z.enum(ALL_FENCE_STYLES).optional().describe('Optional new style.'),
        base: z.enum(FENCE_BASES).optional().describe('Optional new base style.'),
        bss: FenceBssInputSchema.optional().describe(
          'Full FenceBssObject replacing the previous BSS (PUT).',
        ),
      }),
    },
    async (args) => handleUpdateFence(operations, args),
  )

  server.registerTool(
    'remove_fence',
    {
      title: 'Remove fence or railing',
      description: 'Remove a named fence or railing (along with any child gate) from the project.',
      inputSchema: z.object({
        name: z.string().describe('Name of the fence or railing to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveFence(operations, args),
  )

  server.registerTool(
    'list_fences',
    {
      title: 'List fences and railings',
      description:
        'List all fences and railings in the project (optionally filtered by floor) with style, dimensions, gates, and reconciled BSS.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional floor filter: integer floor index or "roof".'),
      }),
    },
    async (args) => handleListFences(operations, args),
  )
}
