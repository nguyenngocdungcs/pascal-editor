import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { applyLotDimensions, ensureFloor0Height, getSiteNode, saveDraft } from '../../helpers/scene'
import {
  formatNumber,
  formatWarningsLine,
  isValidLotDimension,
  LOT_MAX_M,
  LOT_MIN_M,
} from '../../helpers/units'
import { computeLotBounds } from '../rooms/bss'

const MAX_PROJECT_NAME_LENGTH = 200

export type CreateProjectInput = {
  name: string
  lot?: {
    width: number
    depth: number
  }
}

export async function handleCreateProject(
  operations: SceneOperations,
  input: CreateProjectInput,
): Promise<ToolResult> {
  const trimmedName = input.name.trim()
  if (trimmedName.length < 1 || trimmedName.length > MAX_PROJECT_NAME_LENGTH) {
    return toolError(
      'invalid_name',
      `Project name must be between 1 and ${MAX_PROJECT_NAME_LENGTH} characters.`,
      `Provide a non-empty project name with at most ${MAX_PROJECT_NAME_LENGTH} characters.`,
    )
  }

  if (input.lot !== undefined) {
    if (!isValidLotDimension(input.lot.width) || !isValidLotDimension(input.lot.depth)) {
      return toolError(
        'invalid_lot_size',
        `Lot dimensions (${input.lot.width} x ${input.lot.depth} m) are out of range.`,
        `Pass lot width and depth between ${formatNumber(LOT_MIN_M)} and ${formatNumber(LOT_MAX_M)} m.`,
      )
    }
  }

  if (!operations.canCreateProject) {
    return toolError(
      'storage_unavailable',
      'Project storage is unavailable or does not support creating projects.',
      'Check the server storage configuration and try again.',
    )
  }

  const previouslyActive = operations.getActiveScene()
  let status: Awaited<ReturnType<SceneOperations['createProject']>>
  try {
    status = await operations.createProject({
      name: trimmedName,
      isPrivate: true,
    })
  } catch {
    return toolError(
      'storage_unavailable',
      `Could not create project "${trimmedName}" in storage.`,
      'Check the server storage configuration and try again.',
    )
  }

  // If another project was open in this session (or the workspace has no root lot yet),
  // reset to a clean default project before binding the new one.
  if (previouslyActive || !getSiteNode(operations)) {
    operations.loadJSON({ nodes: {}, rootNodeIds: [] })
    operations.loadDefault()
    operations.clearHistory()
  }

  operations.setActiveScene({
    id: status.id,
    name: status.name,
    projectId: status.projectId,
    ownerId: status.ownerId,
    thumbnailUrl: status.thumbnailUrl,
    version: status.version,
  })

  const floor0Height = ensureFloor0Height(operations)

  const lotResult = input.lot
    ? applyLotDimensions(operations, input.lot.width, input.lot.depth)
    : null

  let saved: Awaited<ReturnType<typeof saveDraft>>
  try {
    saved = await saveDraft(operations, 'create_project')
  } catch {
    return toolError(
      'storage_unavailable',
      `Project "${status.name}" was created, but saving its initial draft failed.`,
      'Check the server storage connection and try again.',
    )
  }

  const viewUrl = saved.editorUrl ?? saved.url ?? status.editorUrl ?? status.url

  if (lotResult) {
    const lotBounds = computeLotBounds(lotResult.width, lotResult.depth)
    const usableW = Number((lotBounds.innerMaxX - lotBounds.innerMinX).toFixed(2))
    const usableD = Number((lotBounds.innerMaxZ - lotBounds.innerMinZ).toFixed(2))
    return toolSuccess(
      [
        `Created project "${status.name}".`,
        `View URL: ${viewUrl}`,
        `Lot: ${formatNumber(lotResult.width)} x ${formatNumber(lotResult.depth)} m (${formatNumber(lotResult.area)} m²), front edge: lot south edge.`,
        `Usable interior footprint: ${formatNumber(usableW)} x ${formatNumber(usableD)} m (0.1 m perimeter wall inset on each side).`,
        `Floor 0 ready (height ${formatNumber(floor0Height)} m).`,
        formatWarningsLine(lotResult.warningCount),
      ].join('\n'),
    )
  }

  return toolSuccess(
    [
      `Created project "${status.name}".`,
      `View URL: ${viewUrl}`,
      'Lot: not set yet (using default 30.0 x 30.0 m placeholder). Call set_lot next.',
      `Floor 0 ready (height ${formatNumber(floor0Height)} m).`,
    ].join('\n'),
  )
}

export function registerCreateProjectTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_project',
    {
      title: 'Create project',
      description:
        'Create a new house design project, bind it as the active project, and return its 3D/2D View URL. Optionally set the rectangular lot dimensions (width east-west, depth north-south, in meters) in the same call.',
      inputSchema: z.object({
        name: z.string().describe('Project name (1-200 characters).'),
        lot: z
          .object({
            width: z.number().describe('Lot width along east-west axis in meters (2.0-200.0).'),
            depth: z.number().describe('Lot depth along north-south axis in meters (2.0-200.0).'),
          })
          .optional()
          .describe('Optional rectangular lot dimensions in meters.'),
      }),
    },
    async (args) => handleCreateProject(operations, args),
  )
}
