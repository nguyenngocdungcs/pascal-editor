import type { McpServer } from '@modelcontextprotocol/server'
import { type AnyNodeId, ElevatorNode, generateId, type LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import {
  DEFAULT_ELEVATOR_SHAFT_WALL_M,
  formatNumber,
  formatWarningsLine,
} from '../../helpers/units'
import { syncRenamedEntityInExteriorBss } from '../exterior/helpers'
import {
  getFloorLabel,
  getOrderedFloors,
  isAiArchitectRoofFloor,
  noActiveProjectError,
  saveDraftOrRollback,
} from '../floors/helpers'
import { syncRenamedEntityInItemBss } from '../items/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { isPlainObject } from '../rooms/bss'
import {
  applyElevatorOpeningSync,
  readLotBoundsForRooms,
  runScopedHistoryStep,
} from '../rooms/helpers'
import {
  ElevatorBssInputSchema,
  type ElevatorBssObject,
  preValidateElevatorBss,
  reconcileElevatorBss,
  resolveElevatorBssAndPlacement,
} from './elevator-bss'
import {
  findDuplicateEntityName,
  formatEntityKindLabel,
  generateDefaultEntityName,
  getAllElevators,
  getAllNamedEntities,
  suggestDuplicateEntityName,
  syncRenamedEntityInCrossFloorBss,
  validateCrossFloorName,
} from './placement'

export { applyElevatorOpeningSync }

export type CreateElevatorInput = {
  name?: string
  bss: ElevatorBssObject | Record<string, unknown>
}

export type UpdateElevatorInput = {
  name: string
  new_name?: string
  bss?: ElevatorBssObject | Record<string, unknown>
}

function findElevatorByName(
  elevators: readonly ElevatorNode[],
  rawName: string,
): ElevatorNode | undefined {
  const key = normalizeName(rawName)
  return elevators.find((e) => typeof e.name === 'string' && normalizeName(e.name) === key)
}

function unknownElevatorError(elevators: readonly ElevatorNode[], query: string): ToolErrorResult {
  const names = elevators
    .map((e) => e.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available elevators: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No elevators exist yet. Call create_elevator first.'
  return toolError('unknown_name', `No elevator has the name "${query}".`, fix)
}

function findBuildingIdForFloor(operations: SceneOperations, floor: LevelNode): AnyNodeId | null {
  if (floor.parentId && operations.getNode(floor.parentId as AnyNodeId)?.type === 'building') {
    return floor.parentId as AnyNodeId
  }
  const buildings = operations.findNodes({ type: 'building' })
  return buildings[0] ? (buildings[0].id as AnyNodeId) : null
}

function formatFloorShort(floor: LevelNode): string {
  return isAiArchitectRoofFloor(floor) ? 'roof' : String(floor.level)
}

function formatElevatorSpan(
  fromFloor: LevelNode,
  toFloor: LevelNode,
  skipFloors: readonly LevelNode[],
): string {
  const skipPart =
    skipFloors.length > 0 ? `, skipping ${skipFloors.map(formatFloorShort).join(', ')}` : ''
  return `floors ${formatFloorShort(fromFloor)} -> ${formatFloorShort(toFloor)}${skipPart}`
}

export async function handleCreateElevator(
  operations: SceneOperations,
  input: CreateElevatorInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const orderedFloors = getOrderedFloors(operations)
  const pre = preValidateElevatorBss(input.bss)
  if (!pre.ok) return pre.error

  const allEntities = getAllNamedEntities(operations)
  let elevatorName: string
  if (input.name !== undefined) {
    const validatedName = validateCrossFloorName(input.name, 'Elevator')
    if (!validatedName.ok) return validatedName.error
    elevatorName = validatedName.name
    const dup = findDuplicateEntityName(allEntities, elevatorName)
    if (dup) {
      const suggested = suggestDuplicateEntityName(allEntities, elevatorName)
      return toolError(
        'duplicate_name',
        `A ${formatEntityKindLabel(dup.kind)} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  } else {
    elevatorName = generateDefaultEntityName(allEntities, 'Elevator')
  }

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveElevatorBssAndPlacement({
    pre: pre.data,
    lotBounds,
    orderedFloors,
    allEntities,
  })
  if (!resolved.ok) return resolved.error

  const { plan } = resolved
  const buildingId = findBuildingIdForFloor(operations, plan.fromFloor)
  if (!buildingId) {
    return toolError(
      'no_active_project',
      'Could not find the building structure in the active project.',
      'Create a project first with create_project.',
    )
  }

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      const elevatorNode = ElevatorNode.parse({
        id: generateId('elevator'),
        parentId: buildingId,
        name: elevatorName,
        position: [plan.x, 0, plan.z],
        rotation: plan.rotationRad,
        width: plan.clearWidth,
        depth: plan.clearDepth,
        shaftWidth: plan.clearWidth,
        shaftDepth: plan.clearDepth,
        shaftWallThickness: DEFAULT_ELEVATOR_SHAFT_WALL_M,
        shaftStyle: plan.bss.shaft_style,
        doorWidth: plan.doorWidth,
        doorStyle: plan.bss.door_style,
        fromLevelId: plan.fromFloor.id,
        toLevelId: plan.toFloor.id,
        disabledLevelIds: plan.skipFloors.map((f) => f.id),
        defaultLevelId: plan.fromFloor.id,
        metadata: { bss: plan.bss },
      })
      operations.applyPatch([{ op: 'create', node: elevatorNode, parentId: buildingId }])
      applyElevatorOpeningSync(operations)
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    const msg = error instanceof Error ? error.message : 'Could not create elevator.'
    return toolError(
      'invalid_placement',
      msg,
      'Adjust elevator dimensions or placement and try again.',
    )
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_elevator', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const spanLabel = formatElevatorSpan(plan.fromFloor, plan.toFloor, plan.skipFloors)
  const lines = [
    `Created elevator "${elevatorName}" (${spanLabel}): outer ${formatNumber(plan.bss.width)} x ${formatNumber(plan.bss.depth)} m, door facing ${plan.bss.door_facing}, ${plan.bss.shaft_style} shaft, ${plan.bss.door_style} door.`,
    `BSS: ${JSON.stringify(plan.bss)}`,
  ]
  if (plan.defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${plan.defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export async function handleUpdateElevator(
  operations: SceneOperations,
  input: UpdateElevatorInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allElevators = getAllElevators(operations)
  const existing = findElevatorByName(allElevators, input.name)
  if (!existing) {
    return unknownElevatorError(allElevators, input.name)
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
  const existingName = existing.name ?? 'Elevator'
  let nextName = existingName
  if (hasNewName) {
    const validatedName = validateCrossFloorName(input.new_name!, 'Elevator')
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
  let planResult: ReturnType<typeof resolveElevatorBssAndPlacement> | null = null
  if (hasBss) {
    const pre = preValidateElevatorBss(input.bss)
    if (!pre.ok) return pre.error

    const lotBounds = readLotBoundsForRooms(operations)
    planResult = resolveElevatorBssAndPlacement({
      pre: pre.data,
      lotBounds,
      orderedFloors,
      allEntities: allEntitiesExcludingSelf,
    })
    if (!planResult.ok) return planResult.error
  }

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      if (hasBss && planResult?.ok) {
        const { plan } = planResult
        operations.applyPatch([
          {
            op: 'update',
            id: existing.id,
            data: {
              name: nextName,
              position: [plan.x, 0, plan.z],
              rotation: plan.rotationRad,
              width: plan.clearWidth,
              depth: plan.clearDepth,
              shaftWidth: plan.clearWidth,
              shaftDepth: plan.clearDepth,
              shaftWallThickness: DEFAULT_ELEVATOR_SHAFT_WALL_M,
              shaftStyle: plan.bss.shaft_style,
              doorWidth: plan.doorWidth,
              doorStyle: plan.bss.door_style,
              fromLevelId: plan.fromFloor.id,
              toLevelId: plan.toFloor.id,
              disabledLevelIds: plan.skipFloors.map((f) => f.id),
              defaultLevelId: plan.fromFloor.id,
              metadata: { ...(existing.metadata ?? {}), bss: plan.bss },
            },
          },
        ])
        applyElevatorOpeningSync(operations)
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
    const msg = error instanceof Error ? error.message : 'Could not update elevator.'
    return toolError('invalid_placement', msg, 'Adjust elevator parameters and try again.')
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_elevator', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const updatedNode = operations.getNode(existing.id) as ElevatorNode | null
  const finalBss = planResult?.ok
    ? planResult.plan.bss
    : updatedNode
      ? reconcileElevatorBss(updatedNode, orderedFloors)
      : ({} as ElevatorBssObject)

  const floorById = new Map<string, LevelNode>(orderedFloors.map((f) => [f.id, f]))
  const fromFloor = updatedNode?.fromLevelId ? floorById.get(updatedNode.fromLevelId) : undefined
  const toFloor = updatedNode?.toLevelId ? floorById.get(updatedNode.toLevelId) : undefined
  const skipFloors = (updatedNode?.disabledLevelIds ?? [])
    .map((id) => floorById.get(id))
    .filter((f): f is LevelNode => f !== undefined)
  const spanLabel =
    fromFloor && toFloor
      ? formatElevatorSpan(fromFloor, toFloor, skipFloors)
      : `from ${getFloorLabel(orderedFloors[0]!)}`

  const nameChangePart =
    hasNewName && normalizeName(nextName) !== normalizeName(existingName)
      ? `"${existingName}" -> "${nextName}"`
      : `"${nextName}"`

  return toolSuccess(
    [
      `Updated elevator ${nameChangePart} (${spanLabel}): outer ${formatNumber(finalBss.width)} x ${formatNumber(finalBss.depth)} m, door facing ${finalBss.door_facing}, ${finalBss.shaft_style} shaft, ${finalBss.door_style} door.`,
      `BSS: ${JSON.stringify(finalBss)}`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export function registerElevatorTools(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_elevator',
    {
      title: 'Create elevator',
      description:
        'Create a multi-floor elevator shaft serving a floor range (from_floor to to_floor) with compass door_facing (north, south, east, west), optional skip_floors, and automatic slab/ceiling cutouts.',
      inputSchema: z.object({
        name: z
          .string()
          .optional()
          .describe('Optional unique elevator name (default "Elevator 1", "Elevator 2", ...).'),
        bss: ElevatorBssInputSchema.describe(
          'Elevator BSS configuration specifying door_facing, placement (in, *_of, from, or above), optional width/depth/from_floor/to_floor/skip_floors/shaft_style/door_style.',
        ),
      }),
    },
    async (args) => handleCreateElevator(operations, args),
  )

  server.registerTool(
    'update_elevator',
    {
      title: 'Update elevator',
      description:
        'Rename an existing elevator and/or replace its full BSS configuration (PUT semantics), updating shaft geometry, floor cutouts, and references.',
      inputSchema: z.object({
        name: z.string().describe('Current elevator name (case-insensitive).'),
        new_name: z.string().optional().describe('Optional new unique name.'),
        bss: ElevatorBssInputSchema.optional().describe(
          'Full elevator BSS configuration to replace the current one (PUT).',
        ),
      }),
    },
    async (args) => handleUpdateElevator(operations, args),
  )
}
