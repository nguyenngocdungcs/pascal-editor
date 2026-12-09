import type { McpServer } from '@modelcontextprotocol/server'
import { getDefaultLevelName } from '@pascal-app/core'
import { addLevel } from '@pascal-app/core/agent-operations'
import { type AnyNode, type AnyNodeId, LevelNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import {
  DEFAULT_ROOF_FLOOR_HEIGHT_M,
  DEFAULT_UPPER_FLOOR_HEIGHT_M,
  formatNumber,
  formatWarningsLine,
} from '../../helpers/units'
import {
  AI_ARCHITECT_ROOF_ROLE,
  findRoofFloor,
  formatFloorsNowLine,
  getFloorDisplayName,
  getFloorMetrics,
  getOrderedFloors,
  getPascalRoofContainerLevels,
  noActiveProjectError,
  readFloorElevations,
  saveDraftOrRollback,
  validateAndRoundFloorHeight,
  validateFloorName,
} from './helpers'

export type AddFloorInput = {
  kind?: 'standard' | 'roof'
  height?: number
  name?: string
}

export async function handleAddFloor(
  operations: SceneOperations,
  input: AddFloorInput = {},
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const kind = input.kind ?? 'standard'
  const defaultHeight = kind === 'roof' ? DEFAULT_ROOF_FLOOR_HEIGHT_M : DEFAULT_UPPER_FLOOR_HEIGHT_M

  let height = defaultHeight
  if (input.height !== undefined) {
    const validatedHeight = validateAndRoundFloorHeight(input.height)
    if (!validatedHeight.ok) return validatedHeight.error
    height = validatedHeight.height
  }

  let customName: string | undefined
  if (input.name !== undefined) {
    const validatedName = validateFloorName(input.name)
    if (!validatedName.ok) return validatedName.error
    customName = validatedName.name
  }

  const existingFloors = getOrderedFloors(operations)
  const existingRoof = findRoofFloor(existingFloors)

  if (kind === 'roof' && existingRoof) {
    return toolError(
      'roof_already_exists',
      'This project already has a roof floor.',
      'Use update_floor with floor: "roof" to edit it.',
    )
  }

  const nodes = operations.getNodes()
  const pascalContainers = getPascalRoofContainerLevels(operations)
  const excludedIds = new Set<string>([
    ...pascalContainers.map((c) => c.id),
    ...(kind === 'standard' && existingRoof ? [existingRoof.id] : []),
  ])
  // Exclude Pascal technical roof container levels (and any existing roof terrace when inserting
  // a standard floor underneath) so addLevel computes the next visible floor index cleanly.
  const planningNodes: Record<string, AnyNode> =
    excludedIds.size > 0
      ? Object.fromEntries(
          Object.entries(nodes)
            .filter(([id]) => !excludedIds.has(id))
            .map(([id, node]) => [
              id,
              node.type === 'building'
                ? {
                    ...node,
                    children: node.children.filter((childId) => !excludedIds.has(childId)),
                  }
                : node,
            ]),
        )
      : nodes

  const outcome = addLevel(
    planningNodes,
    { height, ...(customName !== undefined ? { name: customName } : {}) },
    { activeLevelId: null },
  )

  const plannedIndex = outcome.result.floorIndex as number
  const targetIndex = kind === 'standard' && existingRoof ? existingRoof.level : plannedIndex
  const resolvedName = customName ?? (kind === 'roof' ? 'Roof' : getDefaultLevelName(targetIndex))

  const previousGraph = operations.exportSceneGraph()
  let createdFloorId: AnyNodeId | null = null

  operations.runAsSingleHistoryStep(() => {
    if (kind === 'standard' && existingRoof) {
      operations.updateNode(existingRoof.id, { level: existingRoof.level + 1 })
    }

    for (const update of outcome.changes?.update ?? []) {
      operations.updateNode(update.id as AnyNodeId, update.data)
    }

    for (const creation of outcome.changes?.create ?? []) {
      if (creation.node.type === 'level') {
        const prepared = LevelNode.parse({
          ...creation.node,
          level: targetIndex,
          name: resolvedName,
          height,
          metadata:
            kind === 'roof'
              ? { ...creation.node.metadata, aiArchitectRole: AI_ARCHITECT_ROOF_ROLE }
              : creation.node.metadata,
        })
        createdFloorId = operations.createNode(prepared, creation.parentId as AnyNodeId | undefined)
      } else {
        operations.createNode(creation.node, creation.parentId as AnyNodeId | undefined)
      }
    }

    if (pascalContainers.length > 0) {
      const maxVisibleLevel = Math.max(
        targetIndex,
        ...existingFloors.map((f) =>
          kind === 'standard' && existingRoof && f.id === existingRoof.id ? f.level + 1 : f.level,
        ),
      )
      pascalContainers.forEach((container, idx) => {
        const nextLevel = maxVisibleLevel + 1 + idx
        if (container.level !== nextLevel) {
          operations.updateNode(container.id, { level: nextLevel })
        }
      })
    }
  })

  const saveErr = await saveDraftOrRollback(operations, 'add_floor', previousGraph)
  if (saveErr) return saveErr

  const floors = getOrderedFloors(operations)
  const elevations = readFloorElevations(operations)
  const createdFloor = createdFloorId
    ? (operations.getNode(createdFloorId) as LevelNode | null)
    : null
  const displayName = createdFloor ? getFloorDisplayName(createdFloor) : resolvedName
  const { baseElevation } = createdFloor
    ? getFloorMetrics(createdFloor, elevations)
    : { baseElevation: 0 }

  const defaults: string[] = []
  if (input.kind === undefined) defaults.push(`kind = ${kind}`)
  if (input.height === undefined) defaults.push(`height = ${formatNumber(height)} m`)
  if (input.name === undefined) defaults.push(`name = "${displayName}"`)

  const headline =
    kind === 'roof'
      ? `Added roof floor ("${displayName}"): height ${formatNumber(height)} m, base elevation ${formatNumber(baseElevation)} m.`
      : `Added floor ${targetIndex} ("${displayName}"): height ${formatNumber(height)} m, base elevation ${formatNumber(baseElevation)} m.`

  const lines = [headline]
  if (defaults.length > 0) {
    lines.push(`Defaults used: ${defaults.join(', ')}.`)
  }
  lines.push(formatFloorsNowLine(floors, elevations))
  lines.push(formatWarningsLine(0))

  return toolSuccess(lines.join('\n'))
}

export function registerAddFloorTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'add_floor',
    {
      title: 'Add floor',
      description:
        'Add a new floor to the active project: either a standard floor above the topmost standard floor (shifting any roof floor up), or a roof floor on top.',
      inputSchema: z.object({
        kind: z
          .enum(['standard', 'roof'])
          .optional()
          .describe('Floor kind: "standard" (default) or "roof".'),
        height: z
          .number()
          .optional()
          .describe(
            'Floor-to-floor height in meters (2.0-8.0). Defaults to 3.3 for standard or 2.8 for roof.',
          ),
        name: z
          .string()
          .optional()
          .describe(
            'Optional floor name (1-120 characters). Defaults to "Floor <index>" or "Roof".',
          ),
      }),
    },
    async (args) => handleAddFloor(operations, args),
  )
}
