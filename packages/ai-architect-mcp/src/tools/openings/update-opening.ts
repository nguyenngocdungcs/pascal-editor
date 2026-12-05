import type { McpServer } from '@modelcontextprotocol/server'
import { addWallOpening } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNodeId } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { normalizeName } from '../../helpers/names'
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
  validateAndNormalizeOpeningBss,
} from './bss'
import {
  buildAddWallOpeningInput,
  computeInPlaceOpeningUpdatePatch,
  findOpeningByName,
  generateOpeningName,
  getAllOpenings,
  type OpeningNode,
  resolveOpeningTargetWall,
  unknownOpeningError,
} from './helpers'

export type UpdateOpeningInput = {
  name: string
  bss: OpeningBssObject | Record<string, unknown>
}

export async function handleUpdateOpening(
  operations: SceneOperations,
  input: UpdateOpeningInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allOpenings = getAllOpenings(operations)
  const existing = findOpeningByName(allOpenings, input.name)
  if (!existing) {
    return unknownOpeningError(allOpenings, input.name)
  }

  const kind: OpeningKind = existing.type
  const validated = validateAndNormalizeOpeningBss(input.bss, kind)
  if (!validated.ok) return validated.error

  const { bss, roomName, side } = validated.value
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

  const { room, wall, wallLength, t } = resolvedWall.value
  const normalizedBss: OpeningBssObject = {
    ...bss,
    on: `${room.name} / ${side}`,
  }

  const currentWallId = existing.parentId ?? existing.wallId
  const sameWall = wall.id === currentWallId
  const prefix = normalizeName(`${room.name} / ${side} ${kind} `)
  const existingName = existing.name ?? ''
  const sameEdgeName = existingName.length > 0 && normalizeName(existingName).startsWith(prefix)
  const nextName =
    sameWall && sameEdgeName
      ? existingName
      : generateOpeningName(allOpenings, room.name, side, kind, existing.id)

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    if (sameWall) {
      const computedPatch = computeInPlaceOpeningUpdatePatch({
        operations,
        opening: existing,
        wall,
        wallLength,
        t,
        nextName,
        bss: normalizedBss,
      })
      if (!computedPatch.ok) return computedPatch.error

      runScopedHistoryStep(operations, () => {
        operations.updateNode(existing.id, computedPatch.patch)
      })
    } else {
      runScopedHistoryStep(operations, () => {
        const res = applyAgentOp(
          operations,
          addWallOpening,
          buildAddWallOpeningInput({
            kind,
            name: nextName,
            wallId: wall.id,
            t,
            bss: normalizedBss,
          }),
          room.parentId,
        )
        const createdId = (kind === 'door' ? res.doorId : res.windowId) as AnyNodeId | undefined
        if (createdId) {
          const created = operations.getNode(createdId) as OpeningNode | null
          operations.updateNode(createdId, {
            name: nextName,
            metadata: { ...(created?.metadata ?? {}), bss: normalizedBss },
          })
        }
        operations.deleteNode(existing.id, true)
      })
    }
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

  const saveErr = await saveDraftOrRollback(operations, 'update_opening', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const sillPart = kind === 'window' ? `, sill ${formatNumber(normalizedBss.sill!)} m` : ''
  const typeLabel = formatOpeningTypeLabel(kind, normalizedBss)
  const alignPart = formatOpeningAlignmentSummary(normalizedBss)

  const headline =
    nextName === existing.name
      ? `Updated "${existing.name}": ${formatNumber(normalizedBss.width)} x ${formatNumber(normalizedBss.height)} m (${typeLabel})${sillPart}, ${alignPart}.`
      : `Updated "${existing.name}" -> "${nextName}" on ${room.name} / ${side} wall: ${formatNumber(normalizedBss.width)} x ${formatNumber(normalizedBss.height)} m (${typeLabel})${sillPart}, ${alignPart}.`

  return toolSuccess(
    [headline, `BSS: ${JSON.stringify(normalizedBss)}`, formatWarningsLine(newWarningsCount)].join(
      '\n',
    ),
  )
}

export function registerUpdateOpeningTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'update_opening',
    {
      title: 'Update opening',
      description:
        'Replace the full BSS configuration (PUT) of an existing door or window, supporting resizing, type changes, alignment changes, and moving to another wall.',
      inputSchema: z.object({
        name: z
          .string()
          .describe('Current opening name (case-insensitive, e.g. "Living Room / south door 1").'),
        bss: OpeningBssInputSchema.describe(
          'Full BSS object to replace the opening configuration (PUT). Read current BSS via list_openings, edit it, and send the complete object.',
        ),
      }),
    },
    async (args) => handleUpdateOpening(operations, args),
  )
}
