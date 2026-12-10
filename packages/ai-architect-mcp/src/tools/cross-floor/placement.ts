import {
  cutFloorOpening,
  type NodeChange,
  planOwnedFloorOpenings,
  removeFloorOpening,
} from '@pascal-app/core'
import { createStair } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  type AnyNodeId,
  type FloorOpeningNode,
  generateId,
  type LevelNode,
  type StairNode,
  StairSegmentNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { getFloorLabel } from '../floors/helpers'
import type { LotBounds } from '../rooms/bss'
import { applyAgentOp } from '../rooms/helpers'
import { getAllNamedEntities } from './anchor'
import {
  type LightWellBssObject,
  preValidateLightWellBss,
  resolveLightWellBssAndPlacement,
} from './light-well-bss'
import { preValidateStairBss, resolveStairBssAndPlacement, type StairBssObject } from './stair-bss'

export * from './anchor'

export function applyUStairWellBridge(params: {
  operations: SceneOperations
  stairId: AnyNodeId
  stairName: string
  bss: StairBssObject
  pascalTurn?: 'left' | 'right'
}): void {
  const { operations, stairId, stairName, bss, pascalTurn } = params
  const stairNode = operations.getNode(stairId) as StairNode | null
  if (!stairNode) return

  // Multi-floor stairs use open-underside waist slabs (fillToFloor: false) so upper flights
  // never crush lower flights; standalone steps (to_floor: "none") stay solid to the floor.
  const fillToFloor = bss.to_floor === 'none'
  const segments = stairNode.children
    .map((id) => operations.getNode(id))
    .filter((n): n is StairSegmentNode => n?.type === 'stair-segment')

  if (bss.layout === 'u' && bss.well_width && bss.well_width > 0 && pascalTurn) {
    if (segments.length === 4) {
      const [flight1, landing1, landing2, flight2] = segments
      const bridge = StairSegmentNode.parse({
        parentId: stairNode.id,
        segmentType: 'landing',
        visible: true,
        position: [0, 0, 0],
        rotation: 0,
        attachmentSide: pascalTurn,
        width: bss.width,
        length: bss.well_width,
        height: 0,
        stepCount: 0,
        fillToFloor,
        thickness: landing1!.thickness ?? stairNode.thickness,
      })
      operations.applyPatch([
        { op: 'create', node: bridge, parentId: stairNode.id },
        { op: 'update', id: flight1!.id, data: { fillToFloor } },
        { op: 'update', id: landing1!.id, data: { fillToFloor } },
        { op: 'update', id: landing2!.id, data: { attachmentSide: 'front', fillToFloor } },
        { op: 'update', id: flight2!.id, data: { fillToFloor } },
        {
          op: 'update',
          id: stairNode.id,
          data: {
            name: stairName,
            fillToFloor,
            railingPath: 'continuous',
            children: [flight1!.id, landing1!.id, bridge.id, landing2!.id, flight2!.id],
            metadata: { ...(stairNode.metadata ?? {}), bss },
          },
        },
      ])
      const openingPatches = planOwnedFloorOpenings(operations.getNodes(), {
        ownerIds: new Set([stairNode.id]),
      })
      if (openingPatches.length > 0) {
        operations.applyPatch(openingPatches as Patch[])
      }
      return
    }
  }

  operations.applyPatch([
    ...segments.map((seg) => ({
      op: 'update' as const,
      id: seg.id,
      data: { fillToFloor },
    })),
    {
      op: 'update',
      id: stairNode.id,
      data: {
        name: stairName,
        fillToFloor,
        railingPath: 'continuous',
        metadata: { ...(stairNode.metadata ?? {}), bss },
      },
    },
  ])
}

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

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

export type CrossFloorRelocateSnapshot =
  | {
      kind: 'stair'
      id: AnyNodeId
      name: string
      fromLevelId: string
      toLevelId: string | null
      bss: Record<string, unknown>
    }
  | {
      kind: 'light_well'
      id: AnyNodeId
      name: string
      floorId: string
      bss: Record<string, unknown>
    }

/**
 * Re-resolve and relocate a stair or light well from its stored `metadata.bss`.
 * Must be called inside a transaction with `previousGraph` rollback in the caller.
 */
export function relocateCrossFloorFromBss(params: {
  operations: SceneOperations
  snapshot: CrossFloorRelocateSnapshot
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}): { ok: true; nodeId?: AnyNodeId; skipped?: boolean } | { ok: false; error: ToolErrorResult } {
  const { operations, snapshot, orderedFloors, lotBounds } = params

  if (snapshot.kind === 'stair') {
    const pre = preValidateStairBss(snapshot.bss)
    if (!pre.ok) return { ok: true, skipped: true }

    const targetFloor = orderedFloors.find((f) => f.id === snapshot.fromLevelId)
    if (!targetFloor) return { ok: true, skipped: true }
    const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)

    let nextFloor: LevelNode | null = null
    if (pre.data.toFloor !== 'none') {
      nextFloor = orderedFloors[targetFloorIdx + 1] ?? null
      if (!nextFloor) {
        return {
          ok: false,
          error: toolError(
            'unknown_floor',
            `No floor exists above ${getFloorLabel(targetFloor)}.`,
            `Add a floor above ${getFloorLabel(targetFloor)} or set to_floor: "none".`,
          ),
        }
      }
    }

    const allEntitiesExcludingSelf = getAllNamedEntities(operations, snapshot.id)
    const resolved = resolveStairBssAndPlacement({
      pre: pre.data,
      nodes: operations.getNodes(),
      lotBounds,
      targetFloor,
      nextFloor,
      orderedFloors,
      allEntities: allEntitiesExcludingSelf,
    })
    if (!resolved.ok) return resolved

    const ownedOpenings = (
      operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]
    ).filter((o) => o.ownerId === snapshot.id)
    for (const opening of ownedOpenings) {
      const currentNodes = operations.getNodes()
      if (!currentNodes[opening.id]) continue
      const plan = removeFloorOpening(currentNodes, opening.id)
      const patches = structureChangesToPatches(plan.changes)
      if (patches.length > 0) operations.applyPatch(patches)
    }
    if (operations.getNode(snapshot.id)) {
      operations.deleteNode(snapshot.id, true)
    }

    const { plan } = resolved
    try {
      const res = applyAgentOp(
        operations,
        createStair,
        {
          levelId: targetFloor.id,
          name: snapshot.name,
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
        applyUStairWellBridge({
          operations,
          stairId: createdId,
          stairName: snapshot.name,
          bss: plan.bss,
          pascalTurn: plan.pascalTurn,
        })
      }
      return { ok: true, nodeId: createdId }
    } catch (error) {
      if (isAgentRefusal(error)) {
        const code = error.code === 'stair_layout' ? 'invalid_size' : 'invalid_placement'
        const sanitized = error.message.replace(/\b[a-z]+_[a-z0-9]{6,}\b/gi, 'target')
        return {
          ok: false,
          error: toolError(
            code,
            sanitized,
            'Adjust stair placement, layout, or step counts and try again.',
          ),
        }
      }
      throw error
    }
  }

  // Light well
  const pre = preValidateLightWellBss(snapshot.bss)
  if (!pre.ok) return { ok: true, skipped: true }

  const targetFloor = orderedFloors.find((f) => f.id === snapshot.floorId)
  if (!targetFloor) return { ok: true, skipped: true }
  const targetFloorIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
  const belowFloor = targetFloorIdx > 0 ? orderedFloors[targetFloorIdx - 1]! : null

  const allEntitiesExcludingSelf = getAllNamedEntities(operations, snapshot.id)
  const resolved = resolveLightWellBssAndPlacement({
    pre: pre.data,
    lotBounds,
    targetFloor,
    orderedFloors,
    allEntities: allEntitiesExcludingSelf,
  })
  if (!resolved.ok) return resolved

  if (operations.getNode(snapshot.id)) {
    const removePlan = removeFloorOpening(operations.getNodes(), snapshot.id)
    const removePatches = structureChangesToPatches(removePlan.changes)
    if (removePatches.length > 0) operations.applyPatch(removePatches)
  }

  const { plan } = resolved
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
  const createPatches = structureChangesToPatches(cutPlan.changes, {
    name: snapshot.name,
    bss: plan.bss,
  })
  if (createPatches.length > 0) {
    operations.applyPatch(createPatches)
  }
  const deriveIds: AnyNodeId[] = [targetFloor.id]
  if (belowFloor) deriveIds.push(belowFloor.id)
  operations.deriveStructure(deriveIds)

  return { ok: true, nodeId: cutPlan.openingIds[0] as AnyNodeId | undefined }
}
