import type { McpServer } from '@modelcontextprotocol/server'
import { removeFloorOpening, stairFootprintAABB } from '@pascal-app/core'
import { createStair } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNodeId, FloorOpeningNode, LevelNode, StairNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, formatWarningsLine } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorDisplayName,
  getFloorLabel,
  getOrderedFloors,
  isAiArchitectRoofFloor,
  noActiveProjectError,
  resolveFloorTarget,
  saveDraftOrRollback,
  unknownFloorError,
} from '../floors/helpers'
import { syncRenamedEntityInItemBss } from '../items/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { isPlainObject } from '../rooms/bss'
import { applyAgentOp, readLotBoundsForRooms, runScopedHistoryStep } from '../rooms/helpers'
import {
  applyUStairWellBridge,
  findDuplicateEntityName,
  formatEntityKindLabel,
  generateDefaultEntityName,
  getAllNamedEntities,
  getAllStairs,
  suggestDuplicateEntityName,
  syncRenamedEntityInCrossFloorBss,
  validateCrossFloorName,
} from './placement'
import {
  computeStairSegmentsSummary,
  formatStairLayoutLabel,
  preValidateStairBss,
  reconcileStairBss,
  resolveStairBssAndPlacement,
  resolveStairEntryExit,
  StairBssInputSchema,
  type StairBssObject,
} from './stair-bss'

export type CreateStairInput = {
  name?: string
  floor: number | 'roof'
  bss: StairBssObject | Record<string, unknown>
}

export type UpdateStairInput = {
  name: string
  new_name?: string
  bss?: StairBssObject | Record<string, unknown>
}

export type RemoveStairInput = {
  name: string
}

export type ListStairsInput = {
  floor?: FloorTarget
}

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

function findStairByName(stairs: readonly StairNode[], rawName: string): StairNode | undefined {
  const key = normalizeName(rawName)
  return stairs.find((s) => typeof s.name === 'string' && normalizeName(s.name) === key)
}

function unknownStairError(stairs: readonly StairNode[], query: string): ToolErrorResult {
  const names = stairs
    .map((s) => s.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available stairs: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No stairs exist yet. Call create_stair first.'
  return toolError('unknown_name', `No stair has the name "${query}".`, fix)
}

function deleteOwnedStairOpenings(operations: SceneOperations, stairId: string): void {
  const openings = (operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]).filter(
    (o) => o.ownerId === stairId,
  )
  for (const opening of openings) {
    const currentNodes = operations.getNodes()
    if (!currentNodes[opening.id]) continue
    const plan = removeFloorOpening(currentNodes, opening.id)
    const patches: Patch[] = plan.changes.map((c) =>
      c.op === 'create'
        ? {
            op: 'create' as const,
            node: c.node,
            parentId: (c.node.parentId ?? undefined) as AnyNodeId | undefined,
          }
        : c.op === 'delete'
          ? { op: 'delete' as const, id: c.id as AnyNodeId, cascade: true }
          : { op: 'update' as const, id: c.id as AnyNodeId, data: c.data },
    )
    if (patches.length > 0) {
      operations.applyPatch(patches)
    }
  }
}

function translateStairRefusal(error: Error): ToolErrorResult {
  if (isAgentRefusal(error)) {
    const code = error.code === 'stair_layout' ? 'invalid_size' : 'invalid_placement'
    // Strip any internal Pascal node ids from the refusal message
    const sanitized = error.message.replace(/\b[a-z]+_[a-z0-9]{6,}\b/gi, 'target')
    return toolError(
      code,
      sanitized,
      'Adjust stair placement, layout, or step counts and try again.',
    )
  }
  return toolError(
    'invalid_placement',
    'Could not create stair with the given parameters.',
    'Adjust stair parameters and try again.',
  )
}

function formatDestinationLabel(nextFloor: LevelNode | null): string {
  if (!nextFloor) return 'to no floor'
  return `to ${getFloorLabel(nextFloor)}`
}

function formatWellPart(wellWidth: number | undefined): string {
  return wellWidth && wellWidth > 0 ? `, well ${formatNumber(wellWidth)} m` : ''
}

function formatStairAccessPart(
  stair: StairNode | null,
  nodes: Readonly<Record<string, unknown>>,
  destFloor: LevelNode | null,
): string {
  if (!stair) return ''
  const access = resolveStairEntryExit(stair, nodes as Parameters<typeof resolveStairEntryExit>[1])
  if (!access) return ''
  const exitDest = destFloor ? ` on ${getFloorLabel(destFloor)}` : ''
  return `, entry from ${access.entry.facing}, exits ${access.exit.facing}${exitDest}`
}

export async function handleCreateStair(
  operations: SceneOperations,
  input: CreateStairInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  if (input.floor === 'roof') {
    return toolError(
      'invalid_parameter',
      'A stair cannot start on the roof floor.',
      'Pass a standard floor index (0, 1, ...) as "floor". To reach the roof, create the stair on the floor immediately below it.',
    )
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = resolveFloorTarget(orderedFloors, input.floor)
  if (!targetFloor) {
    return unknownFloorError(orderedFloors, input.floor)
  }

  const pre = preValidateStairBss(input.bss)
  if (!pre.ok) return pre.error

  const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
  let nextFloor: LevelNode | null = null
  if (pre.data.toFloor !== 'none') {
    nextFloor = orderedFloors[targetFloorIdx + 1] ?? null
    if (!nextFloor) {
      return toolError(
        'unknown_floor',
        `No floor exists above ${getFloorLabel(targetFloor)}.`,
        `Call add_floor first to add a floor above ${getFloorLabel(targetFloor)}, or pass to_floor: "none" in bss.`,
      )
    }
  }

  const allEntities = getAllNamedEntities(operations)
  let stairName: string
  if (input.name !== undefined) {
    const validatedName = validateCrossFloorName(input.name, 'Stair')
    if (!validatedName.ok) return validatedName.error
    stairName = validatedName.name
    const dup = findDuplicateEntityName(allEntities, stairName)
    if (dup) {
      const suggested = suggestDuplicateEntityName(allEntities, stairName)
      return toolError(
        'duplicate_name',
        `A ${formatEntityKindLabel(dup.kind)} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  } else {
    stairName = generateDefaultEntityName(allEntities, 'Stair')
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveStairBssAndPlacement({
    pre: pre.data,
    nodes: operations.getNodes(),
    lotBounds,
    targetFloor,
    nextFloor,
    orderedFloors,
    allEntities,
  })
  if (!resolved.ok) return resolved.error

  const { plan } = resolved
  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()
  let createdStairId: AnyNodeId | undefined

  try {
    runScopedHistoryStep(operations, () => {
      const res = applyAgentOp(
        operations,
        createStair,
        {
          levelId: targetFloor.id,
          name: stairName,
          x: plan.x,
          z: plan.z,
          rotation: plan.rotationDeg,
          layout: plan.bss.layout,
          ...(plan.pascalTurn ? { turn: plan.pascalTurn } : {}),
          width: plan.bss.width,
          ...(plan.bss.steps !== undefined ? { steps: plan.bss.steps } : {}),
          ...(plan.bss.lower_steps !== undefined ? { lowerSteps: plan.bss.lower_steps } : {}),
          railingMode: plan.pascalRailingMode,
          railingStyle: plan.railingStyle,
          toLevelId: nextFloor ? nextFloor.id : null,
        },
        targetFloor.id,
      )
      createdStairId = res.stairId as AnyNodeId | undefined
      if (createdStairId) {
        applyUStairWellBridge({
          operations,
          stairId: createdStairId,
          stairName,
          bss: plan.bss,
          pascalTurn: plan.pascalTurn,
        })
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return translateStairRefusal(error)
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_stair', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const createdNode = createdStairId
    ? (operations.getNode(createdStairId) as StairNode | null)
    : null
  const nodesAfter = operations.getNodes()
  const actualBox = createdNode ? stairFootprintAABB(createdNode, nodesAfter) : null
  const actualW = actualBox
    ? Number((actualBox.maxX - actualBox.minX).toFixed(2))
    : plan.footprintWidth
  const actualD = actualBox
    ? Number((actualBox.maxZ - actualBox.minZ).toFixed(2))
    : plan.footprintDepth
  const actualSteps = createdNode?.stepCount ?? plan.plannedStepCount

  const stepsStr =
    plan.bss.steps !== undefined ? `${actualSteps} steps` : `${actualSteps} steps (auto)`
  const dirStr = plan.bss.turn
    ? `climbs ${plan.bss.climb} then turns ${plan.bss.turn}`
    : `climbs ${plan.bss.climb}`
  const wellStr = formatWellPart(plan.bss.well_width)
  const accessStr = formatStairAccessPart(createdNode, nodesAfter, nextFloor)

  const lines = [
    `Created stair "${stairName}" on ${getFloorLabel(targetFloor)} (${formatDestinationLabel(nextFloor)}): ${formatStairLayoutLabel(plan.bss.layout)}, width ${formatNumber(plan.bss.width)} m, ${stepsStr}, ${dirStr}, footprint ${formatNumber(actualW)} x ${formatNumber(actualD)} m${wellStr}${accessStr}.`,
    `BSS: ${JSON.stringify(plan.bss)}`,
  ]
  if (plan.defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${plan.defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export async function handleUpdateStair(
  operations: SceneOperations,
  input: UpdateStairInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allStairs = getAllStairs(operations)
  const existing = findStairByName(allStairs, input.name)
  if (!existing) {
    return unknownStairError(allStairs, input.name)
  }

  const hasNewName = input.new_name !== undefined
  const hasBss = input.bss !== undefined
  if (!hasNewName && !hasBss) {
    return toolError(
      'nothing_to_update',
      'No update parameters were provided.',
      'Pass new_name and/or a full bss object.',
    )
  }
  if (hasBss && isPlainObject(input.bss) && Object.keys(input.bss).length === 0 && !hasNewName) {
    return toolError(
      'nothing_to_update',
      'bss object is empty and no new_name was provided.',
      'Pass new_name and/or a complete bss object.',
    )
  }

  const allEntitiesExcludingSelf = getAllNamedEntities(operations, existing.id)
  const existingName = existing.name ?? 'Stair'
  let nextName = existingName
  if (hasNewName) {
    const validatedName = validateCrossFloorName(input.new_name!, 'Stair')
    if (!validatedName.ok) return validatedName.error
    nextName = validatedName.name
    const dup = findDuplicateEntityName(allEntitiesExcludingSelf, nextName, existing.id)
    if (dup) {
      const suggested = suggestDuplicateEntityName(allEntitiesExcludingSelf, nextName)
      return toolError(
        'duplicate_name',
        `A ${formatEntityKindLabel(dup.kind)} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  }

  const orderedFloors = getOrderedFloors(operations)
  const sourceFloorId = existing.fromLevelId ?? existing.parentId
  const targetFloor = orderedFloors.find((f) => f.id === sourceFloorId)
  if (!targetFloor) {
    return toolError(
      'unknown_floor',
      `Stair "${existingName}" is not attached to a valid floor.`,
      'Check the project floor structure.',
    )
  }

  let planResult: ReturnType<typeof resolveStairBssAndPlacement> | null = null
  let nextFloor: LevelNode | null = null

  if (hasBss) {
    const pre = preValidateStairBss(input.bss)
    if (!pre.ok) return pre.error

    const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
    if (pre.data.toFloor !== 'none') {
      nextFloor = orderedFloors[targetFloorIdx + 1] ?? null
      if (!nextFloor) {
        return toolError(
          'unknown_floor',
          `No floor exists above ${getFloorLabel(targetFloor)}.`,
          `Call add_floor first to add a floor above ${getFloorLabel(targetFloor)}, or pass to_floor: "none" in bss.`,
        )
      }
    }

    const lotBounds = readLotBoundsForRooms(operations)
    planResult = resolveStairBssAndPlacement({
      pre: pre.data,
      nodes: operations.getNodes(),
      lotBounds,
      targetFloor,
      nextFloor,
      orderedFloors,
      allEntities: allEntitiesExcludingSelf,
    })
    if (!planResult.ok) return planResult.error
  } else {
    nextFloor = existing.toLevelId
      ? (orderedFloors.find((f) => f.id === existing.toLevelId) ?? null)
      : null
  }

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()
  let activeStairId: AnyNodeId = existing.id

  try {
    runScopedHistoryStep(operations, () => {
      if (hasBss && planResult && planResult.ok) {
        const { plan } = planResult
        deleteOwnedStairOpenings(operations, existing.id)
        operations.deleteNode(existing.id, true)

        const res = applyAgentOp(
          operations,
          createStair,
          {
            levelId: targetFloor.id,
            name: nextName,
            x: plan.x,
            z: plan.z,
            rotation: plan.rotationDeg,
            layout: plan.bss.layout,
            ...(plan.pascalTurn ? { turn: plan.pascalTurn } : {}),
            width: plan.bss.width,
            ...(plan.bss.steps !== undefined ? { steps: plan.bss.steps } : {}),
            ...(plan.bss.lower_steps !== undefined ? { lowerSteps: plan.bss.lower_steps } : {}),
            railingMode: plan.pascalRailingMode,
            railingStyle: plan.railingStyle,
            toLevelId: nextFloor ? nextFloor.id : null,
          },
          targetFloor.id,
        )
        const createdId = res.stairId as AnyNodeId | undefined
        if (createdId) {
          activeStairId = createdId
          applyUStairWellBridge({
            operations,
            stairId: createdId,
            stairName: nextName,
            bss: plan.bss,
            pascalTurn: plan.pascalTurn,
          })
        }
      } else if (hasNewName) {
        operations.updateNode(existing.id, { name: nextName })
      }

      if (hasNewName && nextName !== existingName) {
        syncRenamedEntityInCrossFloorBss(operations, existingName, nextName)
        syncRenamedEntityInItemBss(operations, existingName, nextName)
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return translateStairRefusal(error)
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_stair', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const updatedNode = operations.getNode(activeStairId) as StairNode | null
  const nodesAfter = operations.getNodes()
  const finalBss =
    planResult && planResult.ok
      ? planResult.plan.bss
      : updatedNode
        ? reconcileStairBss(updatedNode, nodesAfter)
        : ({} as StairBssObject)
  const summary = updatedNode ? computeStairSegmentsSummary(updatedNode, nodesAfter) : null

  const actualW = summary?.width ?? finalBss.width ?? 0.9
  const actualD = summary?.depth ?? 0
  const actualSteps = summary?.steps ?? updatedNode?.stepCount ?? 0
  const stepsStr =
    finalBss.steps !== undefined ? `${actualSteps} steps` : `${actualSteps} steps (auto)`
  const dirStr = finalBss.turn
    ? `climbs ${finalBss.climb} then turns ${finalBss.turn}`
    : `climbs ${finalBss.climb}`
  const nameChangePart =
    hasNewName && normalizeName(nextName) !== normalizeName(existingName)
      ? `"${existingName}" -> "${nextName}"`
      : `"${nextName}"`
  const wellStr = formatWellPart(finalBss.well_width)
  const accessStr = formatStairAccessPart(updatedNode, nodesAfter, nextFloor)

  return toolSuccess(
    [
      `Updated stair ${nameChangePart} on ${getFloorLabel(targetFloor)} (${formatDestinationLabel(nextFloor)}): ${formatStairLayoutLabel(finalBss.layout)}, width ${formatNumber(finalBss.width)} m, ${stepsStr}, ${dirStr}, footprint ${formatNumber(actualW)} x ${formatNumber(actualD)} m${wellStr}${accessStr}.`,
      `BSS: ${JSON.stringify(finalBss)}`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export async function handleRemoveStair(
  operations: SceneOperations,
  input: RemoveStairInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allStairs = getAllStairs(operations)
  const target = findStairByName(allStairs, input.name)
  if (!target) {
    return unknownStairError(allStairs, input.name)
  }

  const orderedFloors = getOrderedFloors(operations)
  const floorId = target.fromLevelId ?? target.parentId
  const targetFloor = floorId ? orderedFloors.find((f) => f.id === floorId) : undefined
  const floorLabel = targetFloor ? getFloorLabel(targetFloor) : 'floor 0'

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  runScopedHistoryStep(operations, () => {
    deleteOwnedStairOpenings(operations, target.id)
    operations.deleteNode(target.id, true)
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_stair', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  return toolSuccess(
    [
      `Removed stair "${target.name}" from ${floorLabel}.`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

function formatFloorHeading(floor: LevelNode): string {
  const displayName = getFloorDisplayName(floor)
  if (isAiArchitectRoofFloor(floor)) {
    return `Roof ("${displayName}"):`
  }
  return `Floor ${floor.level} ("${displayName}"):`
}

export async function handleListStairs(
  operations: SceneOperations,
  input: ListStairsInput = {},
): Promise<ToolResult> {
  const active = operations.getActiveScene()
  if (!active) {
    return noActiveProjectError()
  }

  const orderedFloors = getOrderedFloors(operations)
  let targetFloors = orderedFloors
  if (input.floor !== undefined) {
    const resolved = resolveFloorTarget(orderedFloors, input.floor)
    if (!resolved) {
      return unknownFloorError(orderedFloors, input.floor)
    }
    targetFloors = [resolved]
  }

  const nodes = operations.getNodes()
  const allStairs = getAllStairs(operations)
  const floorById = new Map<string, LevelNode>(orderedFloors.map((f) => [f.id, f]))

  const sections: string[] = []
  let totalStairs = 0

  for (const floor of targetFloors) {
    const floorStairs = allStairs
      .filter((s) => (s.fromLevelId ?? s.parentId) === floor.id)
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    if (floorStairs.length === 0) continue

    totalStairs += floorStairs.length
    const lines = [formatFloorHeading(floor)]
    for (const stair of floorStairs) {
      const bss = reconcileStairBss(stair, nodes)
      const summary = computeStairSegmentsSummary(stair, nodes)
      const destFloor = stair.toLevelId ? (floorById.get(stair.toLevelId) ?? null) : null
      const destLabel = destFloor ? `-> ${getFloorLabel(destFloor)}` : '-> no upper floor'
      const stepsLabel =
        bss.steps !== undefined ? `${summary.steps} steps` : `${summary.steps} steps (auto)`
      const dirLabel = summary.turn ? `${summary.climb} -> ${summary.turn}` : summary.climb
      const wellStr = formatWellPart(bss.well_width)
      const accessStr = formatStairAccessPart(stair, nodes, destFloor)
      lines.push(
        `- "${stair.name ?? 'Stair'}" (${destLabel}): ${formatStairLayoutLabel(summary.layout)}, width ${formatNumber(bss.width)} m, ${stepsLabel}, climbs ${dirLabel}, ${formatNumber(summary.width)} x ${formatNumber(summary.depth)} m${wellStr}${accessStr}`,
      )
      lines.push(`  bss: ${JSON.stringify(bss)}`)
    }
    sections.push(lines.join('\n'))
  }

  if (totalStairs === 0) {
    return toolSuccess('No stairs found. Call create_stair to add one.')
  }

  const noun = totalStairs === 1 ? 'stair' : 'stairs'
  return toolSuccess(`${totalStairs} ${noun} in "${active.name}":\n\n${sections.join('\n\n')}`)
}

export function registerStairTools(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_stair',
    {
      title: 'Create stair',
      description:
        'Create a straight, L, or U staircase on a floor using BSS (Building Style Sheet) placement and compass directions (north, south, east, west). Automatically cuts the floor/ceiling opening above unless to_floor is "none".',
      inputSchema: z.object({
        name: z
          .string()
          .optional()
          .describe('Optional unique stair name (default "Stair 1", "Stair 2", ...).'),
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .describe('Starting floor index (0, 1, ...). "roof" is not allowed.'),
        bss: StairBssInputSchema.describe(
          'Stair BSS configuration specifying layout, climb, optional turn/width/steps/lower_steps/railing/railing_style/to_floor, and placement (in, *_of, from, or above).',
        ),
      }),
    },
    async (args) => handleCreateStair(operations, args),
  )

  server.registerTool(
    'update_stair',
    {
      title: 'Update stair',
      description:
        'Rename an existing stair and/or replace its full BSS configuration (PUT semantics), recreating the stair and syncing any references in rooms, stairs, or light wells.',
      inputSchema: z.object({
        name: z.string().describe('Current stair name (case-insensitive).'),
        new_name: z.string().optional().describe('Optional new unique name.'),
        bss: StairBssInputSchema.optional().describe(
          'Full stair BSS configuration to replace the current one (PUT).',
        ),
      }),
    },
    async (args) => handleUpdateStair(operations, args),
  )

  server.registerTool(
    'remove_stair',
    {
      title: 'Remove stair',
      description:
        'Remove a stair by name (case-insensitive) along with its segments and owned floor openings.',
      inputSchema: z.object({
        name: z.string().describe('Name of the stair to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveStair(operations, args),
  )

  server.registerTool(
    'list_stairs',
    {
      title: 'List stairs',
      description:
        'List stairs in the active project (optionally filtered by floor) with dimensions, step counts, and BSS.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional starting floor index (0, 1, ...) or "roof" to filter by.'),
      }),
    },
    async (args) => handleListStairs(operations, args),
  )
}
