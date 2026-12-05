import type { McpServer } from '@modelcontextprotocol/server'
import { addWallOpening } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNodeId } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { formatNumber, formatWarningsLine } from '../../helpers/units'
import { noActiveProjectError, saveDraftOrRollback } from '../floors/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { applyAgentOp, runScopedHistoryStep } from '../rooms/helpers'
import {
  formatOpeningAlignmentSummary,
  formatOpeningTypeLabel,
  OpeningBssInputSchema,
  type OpeningBssObject,
  type OpeningKind,
  OpeningKindSchema,
  validateAndNormalizeOpeningBss,
} from './bss'
import {
  buildAddWallOpeningInput,
  generateOpeningName,
  getAllOpenings,
  type OpeningNode,
  resolveOpeningTargetWall,
} from './helpers'

export type CreateOpeningInput = {
  kind: OpeningKind
  bss: OpeningBssObject | Record<string, unknown>
}

export async function handleCreateOpening(
  operations: SceneOperations,
  input: CreateOpeningInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const parsedKind = OpeningKindSchema.safeParse(input.kind)
  if (!parsedKind.success) {
    return toolError(
      'invalid_parameter',
      `Invalid opening kind "${String(input.kind)}".`,
      'Use kind: "door" or "window".',
    )
  }
  const kind = parsedKind.data

  const validated = validateAndNormalizeOpeningBss(input.bss, kind)
  if (!validated.ok) return validated.error

  const { bss, roomName, side, defaultsUsed } = validated.value
  const resolvedWall = resolveOpeningTargetWall(
    operations,
    roomName,
    side,
    bss.width,
    bss.align,
    bss.offset,
    kind,
  )
  if (!resolvedWall.ok) return resolvedWall.error

  const { room, wall, t } = resolvedWall.value
  const normalizedBss: OpeningBssObject = {
    ...bss,
    on: `${room.name} / ${side}`,
  }

  const openingName = generateOpeningName(getAllOpenings(operations), room.name, side, kind)
  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      const res = applyAgentOp(
        operations,
        addWallOpening,
        buildAddWallOpeningInput({
          kind,
          name: openingName,
          wallId: wall.id,
          t,
          bss: normalizedBss,
        }),
        room.parentId,
      )
      const createdId = (kind === 'door' ? res.doorId : res.windowId) as AnyNodeId | undefined
      if (createdId) {
        const node = operations.getNode(createdId) as OpeningNode | null
        operations.updateNode(createdId, {
          name: openingName,
          metadata: { ...(node?.metadata ?? {}), bss: normalizedBss },
        })
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      const wallLabel = `${room.name} / ${side} wall`
      if (error.code === 'wall_too_short') {
        return toolError(
          'wall_too_short',
          `${wallLabel} is too short for a ${formatNumber(normalizedBss.width)} m ${kind}.`,
          'Reduce opening width to fit the wall.',
        )
      }
      if (error.code === 'wall_too_low') {
        return toolError(
          'invalid_size',
          `${kind === 'door' ? 'Door' : 'Window'} height (${formatNumber(normalizedBss.height)} m) exceeds the height of ${wallLabel}.`,
          'Reduce opening height or raise the floor height with update_floor.',
        )
      }
      return toolError(
        'invalid_placement',
        `Could not place ${kind} on ${wallLabel}.`,
        'Adjust opening dimensions or placement and try again.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_opening', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const sillPart = kind === 'window' ? `, sill ${formatNumber(normalizedBss.sill!)} m` : ''
  const typeLabel = formatOpeningTypeLabel(kind, normalizedBss)
  const alignPart = formatOpeningAlignmentSummary(normalizedBss)

  const lines = [
    `Created ${kind} "${openingName}" on ${room.name} / ${side} wall: ${formatNumber(normalizedBss.width)} x ${formatNumber(normalizedBss.height)} m (${typeLabel})${sillPart}, ${alignPart}.`,
    `BSS: ${JSON.stringify(normalizedBss)}`,
  ]
  if (defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export function registerCreateOpeningTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_opening',
    {
      title: 'Create opening',
      description:
        'Create a door or window on a room wall edge using a BSS (Building Style Sheet) specification.',
      inputSchema: z.object({
        kind: OpeningKindSchema.describe('Opening kind: "door" or "window".'),
        bss: OpeningBssInputSchema.describe(
          'Building Style Sheet object specifying "on" ("<room> / <side>"), optional width, height, sill (window), type, align, offset, opening_kind, swing, and hinge.',
        ),
      }),
    },
    async (args) => handleCreateOpening(operations, args),
  )
}
