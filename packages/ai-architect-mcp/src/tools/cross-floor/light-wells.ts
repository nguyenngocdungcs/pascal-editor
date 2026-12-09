import type { McpServer } from '@modelcontextprotocol/server'
import { cutFloorOpening, type NodeChange, removeFloorOpening } from '@pascal-app/core'
import {
  type AnyNodeId,
  type FloorOpeningNode,
  generateId,
  type LevelNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, formatWarningsLine } from '../../helpers/units'
import { syncRenamedEntityInExteriorBss } from '../exterior/helpers'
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
import { readLotBoundsForRooms, runScopedHistoryStep } from '../rooms/helpers'
import {
  LightWellBssInputSchema,
  type LightWellBssObject,
  preValidateLightWellBss,
  reconcileLightWellBss,
  resolveLightWellBssAndPlacement,
} from './light-well-bss'
import {
  findDuplicateEntityName,
  generateDefaultEntityName,
  getAllLightWells,
  getAllNamedEntities,
  suggestDuplicateEntityName,
  syncRenamedEntityInCrossFloorBss,
  validateCrossFloorName,
} from './placement'

export type CreateLightWellInput = {
  name?: string
  floor: FloorTarget
  bss: LightWellBssObject | Record<string, unknown>
}

export type UpdateLightWellInput = {
  name: string
  new_name?: string
  bss?: LightWellBssObject | Record<string, unknown>
}

export type RemoveLightWellInput = {
  name: string
}

export type ListLightWellsInput = {
  floor?: FloorTarget
}

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

function findLightWellByName(
  lightWells: readonly FloorOpeningNode[],
  rawName: string,
): FloorOpeningNode | undefined {
  const key = normalizeName(rawName)
  return lightWells.find((lw) => typeof lw.name === 'string' && normalizeName(lw.name) === key)
}

function unknownLightWellError(
  lightWells: readonly FloorOpeningNode[],
  query: string,
): ToolErrorResult {
  const names = lightWells
    .map((lw) => lw.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available light wells: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No light wells exist yet. Call create_light_well first.'
  return toolError('unknown_name', `No light well has the name "${query}".`, fix)
}

function structureChangesToPatches(
  changes: readonly NodeChange[],
  overrideLightWell?: { name: string; bss: LightWellBssObject },
): Patch[] {
  return changes.map((c) => {
    if (c.op === 'create') {
      const node =
        overrideLightWell && c.node.type === 'floor-opening'
          ? {
              ...c.node,
              name: overrideLightWell.name,
              metadata: {
                ...(c.node.metadata ?? {}),
                crossFloorKind: 'light_well',
                bss: overrideLightWell.bss,
              },
            }
          : c.node
      return {
        op: 'create' as const,
        node,
        parentId: (node.parentId ?? undefined) as AnyNodeId | undefined,
      }
    }
    if (c.op === 'update') {
      return { op: 'update' as const, id: c.id as AnyNodeId, data: c.data }
    }
    return { op: 'delete' as const, id: c.id as AnyNodeId, cascade: true }
  })
}

export async function handleCreateLightWell(
  operations: SceneOperations,
  input: CreateLightWellInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  if (input.floor === 0) {
    return toolError(
      'invalid_floor',
      'Cannot create a light well on floor 0 (ground slab).',
      'Create the light well on floor 1 or higher (or "roof") to cut that floor slab and the ceiling below.',
    )
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = resolveFloorTarget(orderedFloors, input.floor)
  if (!targetFloor) {
    return unknownFloorError(orderedFloors, input.floor)
  }

  const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
  const belowFloor = targetFloorIdx > 0 ? orderedFloors[targetFloorIdx - 1]! : null

  const pre = preValidateLightWellBss(input.bss)
  if (!pre.ok) return pre.error

  const allEntities = getAllNamedEntities(operations)
  let lightWellName: string
  if (input.name !== undefined) {
    const validatedName = validateCrossFloorName(input.name, 'Light well')
    if (!validatedName.ok) return validatedName.error
    lightWellName = validatedName.name
    const dup = findDuplicateEntityName(allEntities, lightWellName)
    if (dup) {
      const suggested = suggestDuplicateEntityName(allEntities, lightWellName)
      return toolError(
        'duplicate_name',
        `A ${dup.kind === 'light_well' ? 'light well' : dup.kind} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  } else {
    lightWellName = generateDefaultEntityName(allEntities, 'Light Well')
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveLightWellBssAndPlacement({
    pre: pre.data,
    lotBounds,
    targetFloor,
    orderedFloors,
    allEntities,
  })
  if (!resolved.ok) return resolved.error

  const { plan } = resolved
  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      const cutPlan = cutFloorOpening(operations.getNodes(), {
        levelId: targetFloor.id,
        rect: {
          x: plan.rect.minX,
          z: plan.rect.minZ,
          width: plan.width,
          depth: plan.depth,
        },
        drawnOn: 'floor',
        cutsPrimary: true,
        cutsAdjacent: true,
        source: 'manual',
        mintId: () => generateId('floor-opening'),
      })
      const patches = structureChangesToPatches(cutPlan.changes, {
        name: lightWellName,
        bss: plan.bss,
      })
      if (patches.length > 0) {
        operations.applyPatch(patches)
      }
      const deriveIds: AnyNodeId[] = [targetFloor.id]
      if (belowFloor) deriveIds.push(belowFloor.id)
      operations.deriveStructure(deriveIds)
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    const msg = error instanceof Error ? error.message : 'Could not create light well.'
    return toolError(
      'invalid_placement',
      msg,
      'Adjust light well dimensions or placement and try again.',
    )
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_light_well', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const floorLabel = getFloorLabel(targetFloor)
  const cutsNote = belowFloor
    ? ` (cuts ${floorLabel} slab and ${getFloorLabel(belowFloor)} ceiling)`
    : ` (cuts ${floorLabel} slab)`

  const lines = [
    `Created light well "${lightWellName}" on ${floorLabel}${cutsNote}: ${formatNumber(plan.width)} x ${formatNumber(plan.depth)} m, ${plan.anchorSummary}.`,
    `BSS: ${JSON.stringify(plan.bss)}`,
  ]
  if (plan.defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${plan.defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export async function handleUpdateLightWell(
  operations: SceneOperations,
  input: UpdateLightWellInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allLightWells = getAllLightWells(operations)
  const existing = findLightWellByName(allLightWells, input.name)
  if (!existing) {
    return unknownLightWellError(allLightWells, input.name)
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
  const existingName = existing.name ?? 'Light Well'
  let nextName = existingName
  if (hasNewName) {
    const validatedName = validateCrossFloorName(input.new_name!, 'Light well')
    if (!validatedName.ok) return validatedName.error
    nextName = validatedName.name
    const dup = findDuplicateEntityName(allEntitiesExcludingSelf, nextName, existing.id)
    if (dup) {
      const suggested = suggestDuplicateEntityName(allEntitiesExcludingSelf, nextName)
      return toolError(
        'duplicate_name',
        `A ${dup.kind === 'light_well' ? 'light well' : dup.kind} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = orderedFloors.find((f) => f.id === existing.parentId)
  if (!targetFloor) {
    return toolError(
      'unknown_floor',
      `Light well "${existingName}" is not attached to a valid floor.`,
      'Check the project floor structure.',
    )
  }
  const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
  const belowFloor = targetFloorIdx > 0 ? orderedFloors[targetFloorIdx - 1]! : null

  let planResult: ReturnType<typeof resolveLightWellBssAndPlacement> | null = null
  if (hasBss) {
    const pre = preValidateLightWellBss(input.bss)
    if (!pre.ok) return pre.error

    const lotBounds = readLotBoundsForRooms(operations)
    planResult = resolveLightWellBssAndPlacement({
      pre: pre.data,
      lotBounds,
      targetFloor,
      orderedFloors,
      allEntities: allEntitiesExcludingSelf,
    })
    if (!planResult.ok) return planResult.error
  }

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()
  let activeId: AnyNodeId = existing.id

  try {
    runScopedHistoryStep(operations, () => {
      if (hasBss && planResult && planResult.ok) {
        const { plan } = planResult
        const removePlan = removeFloorOpening(operations.getNodes(), existing.id)
        const removePatches = structureChangesToPatches(removePlan.changes)
        if (removePatches.length > 0) {
          operations.applyPatch(removePatches)
        }

        const cutPlan = cutFloorOpening(operations.getNodes(), {
          levelId: targetFloor.id,
          rect: {
            x: plan.rect.minX,
            z: plan.rect.minZ,
            width: plan.width,
            depth: plan.depth,
          },
          drawnOn: 'floor',
          cutsPrimary: true,
          cutsAdjacent: true,
          source: 'manual',
          mintId: () => generateId('floor-opening'),
        })
        if (cutPlan.openingIds[0]) {
          activeId = cutPlan.openingIds[0] as AnyNodeId
        }
        const createPatches = structureChangesToPatches(cutPlan.changes, {
          name: nextName,
          bss: plan.bss,
        })
        if (createPatches.length > 0) {
          operations.applyPatch(createPatches)
        }
        const deriveIds: AnyNodeId[] = [targetFloor.id]
        if (belowFloor) deriveIds.push(belowFloor.id)
        operations.deriveStructure(deriveIds)
      } else if (hasNewName) {
        operations.updateNode(existing.id, { name: nextName })
      }

      if (hasNewName && nextName !== existingName) {
        syncRenamedEntityInCrossFloorBss(operations, existingName, nextName)
        syncRenamedEntityInItemBss(operations, existingName, nextName)
        syncRenamedEntityInExteriorBss(operations, existingName, nextName)
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    const msg = error instanceof Error ? error.message : 'Could not update light well.'
    return toolError('invalid_placement', msg, 'Adjust light well parameters and try again.')
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_light_well', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const updatedNode = operations.getNode(activeId) as FloorOpeningNode | null
  const reconciled = updatedNode ? reconcileLightWellBss(updatedNode) : null
  const finalBss =
    planResult && planResult.ok
      ? planResult.plan.bss
      : (reconciled?.bss ?? ({} as LightWellBssObject))
  const finalW = planResult && planResult.ok ? planResult.plan.width : (reconciled?.width ?? 0)
  const finalD = planResult && planResult.ok ? planResult.plan.depth : (reconciled?.depth ?? 0)
  const nameChangePart =
    hasNewName && normalizeName(nextName) !== normalizeName(existingName)
      ? `"${existingName}" -> "${nextName}"`
      : `"${nextName}"`

  return toolSuccess(
    [
      `Updated light well ${nameChangePart} on ${getFloorLabel(targetFloor)}: ${formatNumber(finalW)} x ${formatNumber(finalD)} m.`,
      `BSS: ${JSON.stringify(finalBss)}`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export async function handleRemoveLightWell(
  operations: SceneOperations,
  input: RemoveLightWellInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allLightWells = getAllLightWells(operations)
  const target = findLightWellByName(allLightWells, input.name)
  if (!target) {
    return unknownLightWellError(allLightWells, input.name)
  }

  const orderedFloors = getOrderedFloors(operations)
  const targetFloor = orderedFloors.find((f) => f.id === target.parentId)
  const targetFloorIdx = targetFloor ? orderedFloors.findIndex((f) => f.id === targetFloor.id) : -1
  const belowFloor = targetFloorIdx > 0 ? orderedFloors[targetFloorIdx - 1]! : null
  const floorLabel = targetFloor ? getFloorLabel(targetFloor) : 'floor 1'

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  runScopedHistoryStep(operations, () => {
    const plan = removeFloorOpening(operations.getNodes(), target.id)
    const patches = structureChangesToPatches(plan.changes)
    if (patches.length > 0) {
      operations.applyPatch(patches)
    }
    const deriveIds: AnyNodeId[] = []
    if (targetFloor) deriveIds.push(targetFloor.id)
    if (belowFloor) deriveIds.push(belowFloor.id)
    if (deriveIds.length > 0) {
      operations.deriveStructure(deriveIds)
    }
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_light_well', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  return toolSuccess(
    [
      `Removed light well "${target.name}" from ${floorLabel}.`,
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

export async function handleListLightWells(
  operations: SceneOperations,
  input: ListLightWellsInput = {},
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

  const allLightWells = getAllLightWells(operations)
  const sections: string[] = []
  let total = 0

  for (const floor of targetFloors) {
    const floorLightWells = allLightWells
      .filter((lw) => lw.parentId === floor.id)
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    if (floorLightWells.length === 0) continue

    total += floorLightWells.length
    const lines = [formatFloorHeading(floor)]
    for (const lw of floorLightWells) {
      const { bss, width, depth } = reconcileLightWellBss(lw)
      lines.push(
        `- "${lw.name ?? 'Light Well'}": ${formatNumber(width)} x ${formatNumber(depth)} m`,
      )
      lines.push(`  bss: ${JSON.stringify(bss)}`)
    }
    sections.push(lines.join('\n'))
  }

  if (total === 0) {
    return toolSuccess('No light wells found. Call create_light_well to add one.')
  }

  const noun = total === 1 ? 'light well' : 'light wells'
  return toolSuccess(`${total} ${noun} in "${active.name}":\n\n${sections.join('\n\n')}`)
}

export function registerLightWellTools(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_light_well',
    {
      title: 'Create light well',
      description:
        'Create a rectangular light well opening on floor >= 1 or "roof", cutting that floor slab and the ceiling of the floor immediately below.',
      inputSchema: z.object({
        name: z
          .string()
          .optional()
          .describe(
            'Optional unique light well name (default "Light Well 1", "Light Well 2", ...).',
          ),
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .describe('Target floor index (>= 1) or "roof". Floor 0 is not allowed.'),
        bss: LightWellBssInputSchema.describe(
          'Light well BSS configuration specifying width, depth (or "full"), and placement (in, *_of, from, or above).',
        ),
      }),
    },
    async (args) => handleCreateLightWell(operations, args),
  )

  server.registerTool(
    'update_light_well',
    {
      title: 'Update light well',
      description:
        'Rename an existing light well and/or replace its full BSS configuration (PUT semantics), recreating the opening and syncing any references.',
      inputSchema: z.object({
        name: z.string().describe('Current light well name (case-insensitive).'),
        new_name: z.string().optional().describe('Optional new unique name.'),
        bss: LightWellBssInputSchema.optional().describe(
          'Full light well BSS configuration to replace the current one (PUT).',
        ),
      }),
    },
    async (args) => handleUpdateLightWell(operations, args),
  )

  server.registerTool(
    'remove_light_well',
    {
      title: 'Remove light well',
      description: 'Remove a light well opening by name (case-insensitive).',
      inputSchema: z.object({
        name: z.string().describe('Name of the light well to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveLightWell(operations, args),
  )

  server.registerTool(
    'list_light_wells',
    {
      title: 'List light wells',
      description:
        'List light wells in the active project (optionally filtered by floor) with dimensions and BSS.',
      inputSchema: z.object({
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Optional floor index (1, ...) or "roof" to filter by.'),
      }),
    },
    async (args) => handleListLightWells(operations, args),
  )
}
