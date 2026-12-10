import type { McpServer } from '@modelcontextprotocol/server'
import { resolveRoofElevation } from '@pascal-app/core'
import { createRoof } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  type AnyNode,
  type AnyNodeId,
  getActiveRoofHeight,
  getRoofSegmentVisibleTopBounds,
  getSegmentSlopeFrame,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  roofTypeHasRakes,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, formatWarningsLine, roundToGrid } from '../../helpers/units'
import {
  type FloorTarget,
  getFloorLabel,
  getOrderedFloors,
  getPascalRoofContainerLevels,
  isPascalRoofContainerLevel,
  noActiveProjectError,
  resolveFloorTarget,
  saveDraftOrRollback,
  unknownFloorError,
} from '../floors/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { isPlainObject, type LotBounds, type Rect2D } from '../rooms/bss'
import { applyAgentOp, readLotBoundsForRooms, runScopedHistoryStep } from '../rooms/helpers'
import {
  findExteriorDuplicateName,
  generateDefaultExteriorName,
  getAllRoofs,
  getRoofCoveredFloor,
  sanitizePascalIds,
  suggestUniqueExteriorName,
  validateExteriorName,
} from './helpers'
import {
  type AiRoofSystem,
  type AiRoofType,
  defaultOverhangForType,
  expandRectByOverhang,
  formatRoofOverhang,
  isGlazedSupportedRoofType,
  isRidgeRoofType,
  isUniformOverhang,
  ROOF_MIN_SIZE_M,
  ROOF_SYSTEMS,
  ROOF_TYPES,
  RoofBssInputSchema,
  type RoofBssObject,
  type RoofRidge,
  reconcileRoofBss,
  resolveOverhangSides,
  resolveRoofBssRect,
  validateAndNormalizeRoofBss,
} from './roof-bss'

export type CreateRoofInput = {
  name?: string
  floor?: FloorTarget
  type?: AiRoofType
  system?: AiRoofSystem
  bss?: RoofBssObject | Record<string, unknown>
}

export type UpdateRoofInput = {
  name: string
  new_name?: string
  type?: AiRoofType
  system?: AiRoofSystem
  bss?: RoofBssObject | Record<string, unknown>
}

export type RemoveRoofInput = {
  name: string
}

export type ListRoofsInput = Record<string, never>

function findRoofByName(roofs: readonly RoofNode[], rawName: string): RoofNode | undefined {
  const key = normalizeName(rawName)
  return roofs.find((r) => typeof r.name === 'string' && normalizeName(r.name) === key)
}

function unknownRoofError(roofs: readonly RoofNode[], query: string): ToolErrorResult {
  const names = roofs
    .map((r) => r.name)
    .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available roofs: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No roofs exist yet. Call create_roof first.'
  return toolError('unknown_name', `No roof has the name "${query}".`, fix)
}

function validateTypeAndSystem(
  rawType: unknown,
  rawSystem: unknown,
): { ok: true; type: AiRoofType; system: AiRoofSystem } | { ok: false; error: ToolErrorResult } {
  const type = (rawType ?? 'flat') as string
  if (typeof type !== 'string' || !ROOF_TYPES.includes(type as AiRoofType)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `Invalid roof type "${String(rawType)}".`,
        `Use one of: ${ROOF_TYPES.join(', ')}.`,
      ),
    }
  }
  const system = (rawSystem ?? 'standard') as string
  if (typeof system !== 'string' || !ROOF_SYSTEMS.includes(system as AiRoofSystem)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `Invalid roof system "${String(rawSystem)}".`,
        `Use one of: ${ROOF_SYSTEMS.join(', ')}.`,
      ),
    }
  }
  if (system === 'glazed' && !isGlazedSupportedRoofType(type as AiRoofType)) {
    return {
      ok: false,
      error: toolError(
        'invalid_parameter',
        `Glazed roof system is not supported for roof type "${type}".`,
        'Use system: "glazed" only with type: "gable", "shed", or "barrel", or set system: "standard".',
      ),
    }
  }
  return { ok: true, type: type as AiRoofType, system: system as AiRoofSystem }
}

type PreservedRoofMaterials = {
  roofFields: Partial<RoofNode>
  fasciaFields: Partial<RoofSegmentNode>
  glazedSlots?: Record<string, string>
}

function extractPreservedRoofMaterials(
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PreservedRoofMaterials {
  const roofFields: Partial<RoofNode> = {}
  const roofKeys = [
    'material',
    'materialPreset',
    'topMaterial',
    'topMaterialPreset',
    'edgeMaterial',
    'edgeMaterialPreset',
    'wallMaterial',
    'wallMaterialPreset',
    'heelMaterial',
    'heelMaterialPreset',
    'slots',
  ] as const
  for (const key of roofKeys) {
    const val = roof[key]
    if (val !== undefined) {
      ;(roofFields as Record<string, unknown>)[key] = val
    }
  }

  const segments = roof.children
    .map((id) => nodes[id])
    .filter((n): n is RoofSegmentNode => n?.type === 'roof-segment')
  const firstSeg = segments[0]
  const fasciaFields: Partial<RoofSegmentNode> = {}
  if (firstSeg) {
    if (firstSeg.fasciaMaterial !== undefined) fasciaFields.fasciaMaterial = firstSeg.fasciaMaterial
    if (firstSeg.fasciaMaterialPreset !== undefined) {
      fasciaFields.fasciaMaterialPreset = firstSeg.fasciaMaterialPreset
    }
  }
  const glazedSlots =
    firstSeg?.roofSystem === 'glazed' && firstSeg.slots ? { ...firstSeg.slots } : undefined
  return { roofFields, fasciaFields, glazedSlots }
}

function clampFloorCoverRoofToLotBounds(
  operations: SceneOperations,
  roofId: AnyNodeId,
  lotBounds: LotBounds,
): void {
  const roof = operations.getNode(roofId) as RoofNode | null
  if (!roof) return

  const cos = Math.cos(roof.rotation)
  const sin = Math.sin(roof.rotation)
  const toWorld = (lx: number, lz: number): [number, number] => [
    roof.position[0] + lx * cos + lz * sin,
    roof.position[2] - lx * sin + lz * cos,
  ]

  const segmentIds = roof.children
    .map((id) => operations.getNode(id as AnyNodeId))
    .filter((n): n is RoofSegmentNode => n?.type === 'roof-segment')
    .map((s) => s.id)

  for (const segId of segmentIds) {
    operations.updateNode(segId, { wallThickness: 0 })
  }

  for (const segId of segmentIds) {
    const seg = operations.getNode(segId) as RoofSegmentNode | null
    if (!seg) continue
    const sc = Math.cos(seg.rotation)
    const ss = Math.sin(seg.rotation)
    const vis = getRoofSegmentVisibleTopBounds(seg)
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    for (const [sx, sz] of [
      [vis.minX, vis.minZ],
      [vis.maxX, vis.minZ],
      [vis.maxX, vis.maxZ],
      [vis.minX, vis.maxZ],
    ] as const) {
      const rx = seg.position[0] + sx * sc + sz * ss
      const rz = seg.position[2] - sx * ss + sz * sc
      const [wx, wz] = toWorld(rx, rz)
      if (wx < minX) minX = wx
      if (wx > maxX) maxX = wx
      if (wz < minZ) minZ = wz
      if (wz > maxZ) maxZ = wz
    }

    const wOver = Math.max(0, lotBounds.minX - minX)
    const eOver = Math.max(0, maxX - lotBounds.maxX)
    const nOver = Math.max(0, lotBounds.minZ - minZ)
    const sOver = Math.max(0, maxZ - lotBounds.maxZ)
    if (wOver <= 1e-4 && eOver <= 1e-4 && nOver <= 1e-4 && sOver <= 1e-4) continue

    const totalCos = Math.abs(cos * sc - sin * ss)
    const totalSin = Math.abs(sin * sc + cos * ss)
    const shrinkW = totalCos * (wOver + eOver) + totalSin * (nOver + sOver)
    const shrinkD = totalSin * (wOver + eOver) + totalCos * (nOver + sOver)
    const nextWidth = Math.max(ROOF_MIN_SIZE_M, Number((seg.width - shrinkW).toFixed(4)))
    const nextDepth = Math.max(ROOF_MIN_SIZE_M, Number((seg.depth - shrinkD).toFixed(4)))

    const shiftWorldX = (wOver - eOver) / 2
    const shiftWorldZ = (nOver - sOver) / 2

    if (segmentIds.length === 1) {
      const currentRoof = operations.getNode(roofId) as RoofNode
      operations.updateNode(roofId, {
        position: [
          Number((currentRoof.position[0] + shiftWorldX).toFixed(4)),
          currentRoof.position[1],
          Number((currentRoof.position[2] + shiftWorldZ).toFixed(4)),
        ],
      })
      operations.updateNode(segId, { width: nextWidth, depth: nextDepth })
    } else {
      const localShiftX = shiftWorldX * cos - shiftWorldZ * sin
      const localShiftZ = shiftWorldX * sin + shiftWorldZ * cos
      operations.updateNode(segId, {
        width: nextWidth,
        depth: nextDepth,
        position: [
          Number((seg.position[0] + localShiftX).toFixed(4)),
          seg.position[1],
          Number((seg.position[2] + localShiftZ).toFixed(4)),
        ],
      })
    }
  }
}

function buildManualRoofOnHostLevel(params: {
  operations: SceneOperations
  roofName: string
  targetFloor: LevelNode
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
  type: AiRoofType
  system: AiRoofSystem
  bss: RoofBssObject
  rect: Rect2D
  preserved?: PreservedRoofMaterials
}): { roofId: AnyNodeId } {
  const {
    operations,
    roofName,
    targetFloor,
    orderedFloors,
    lotBounds,
    type,
    system,
    bss,
    rect,
    preserved,
  } = params
  const targetIdx = orderedFloors.findIndex((f) => f.id === targetFloor.id)
  const aboveVisible =
    targetIdx >= 0 && targetIdx < orderedFloors.length - 1 ? orderedFloors[targetIdx + 1]! : null

  let hostLevel: LevelNode
  if (aboveVisible) {
    hostLevel = aboveVisible
  } else {
    const existingContainers = getPascalRoofContainerLevels(operations).filter(
      (c) => c.parentId === targetFloor.parentId,
    )
    if (existingContainers.length > 0) {
      hostLevel = existingContainers[0]!
    } else {
      const createdLevel = LevelNode.parse({
        name: 'Roof',
        parentId: targetFloor.parentId,
        level: targetFloor.level + 1,
        height: 2.0,
        children: [],
        metadata: { role: 'roof' },
      })
      operations.createNode(
        createdLevel,
        (targetFloor.parentId ?? undefined) as AnyNodeId | undefined,
      )
      hostLevel = operations.getNode(createdLevel.id) as LevelNode
    }
  }

  const sides = resolveOverhangSides(bss.overhang, type)
  const uniformOverhang = isUniformOverhang(sides)
  const effectiveRect =
    type === 'flat' && !uniformOverhang ? expandRectByOverhang(rect, sides) : rect

  const worldW = Number((effectiveRect.maxX - effectiveRect.minX).toFixed(4))
  const worldD = Number((effectiveRect.maxZ - effectiveRect.minZ).toFixed(4))
  const centerX = Number(((effectiveRect.minX + effectiveRect.maxX) / 2).toFixed(4))
  const centerZ = Number(((effectiveRect.minZ + effectiveRect.maxZ) / 2).toFixed(4))

  const ridge: RoofRidge = bss.ridge ?? 'east-west'
  const rotate90 = isRidgeRoofType(type) && ridge === 'north-south'
  const segWidth = rotate90 ? worldD : worldW
  const segDepth = rotate90 ? worldW : worldD
  const roofRotation = rotate90 ? Math.PI / 2 : 0

  const pitch = bss.pitch ?? (type === 'flat' ? 0 : 30)
  const wallHeight = bss.wall_height ?? 0

  const zeroCoverOverhang = bss.cover === 'floor' && uniformOverhang && sides.north === 0
  let planOverhang = uniformOverhang ? sides.north : 0
  let gableOverhang: number | undefined
  let trimPatch: Partial<RoofSegmentNode['trim']> | undefined
  let forceZeroWallThickness = zeroCoverOverhang

  if (!uniformOverhang) {
    if (type === 'flat') {
      // Flat roof expands the segment rect directly so each side has exact overhang.
      planOverhang = 0
      forceZeroWallThickness = true
    } else {
      // Map world sides to segment-local sides (left=-X, right=+X, back=-Z, front=+Z).
      const localLeft = rotate90 ? sides.south : sides.west
      const localRight = rotate90 ? sides.north : sides.east
      const localBack = rotate90 ? sides.west : sides.north
      const localFront = rotate90 ? sides.east : sides.south
      const hasZero = localLeft === 0 || localRight === 0 || localBack === 0 || localFront === 0
      if (hasZero) forceZeroWallThickness = true

      // shortcut: sloped RoofSegmentNode has one eave overhang and one gableOverhang; opposite non-zero sides on the same axis use the larger value.
      if (roofTypeHasRakes(type)) {
        planOverhang = Math.max(localBack, localFront)
        gableOverhang = Math.max(localLeft, localRight)
        const trim: Partial<RoofSegmentNode['trim']> = {}
        if (localLeft === 0 && gableOverhang > 0) trim.left = 0.001
        if (localRight === 0 && gableOverhang > 0) trim.right = 0.001
        if (localBack === 0 && planOverhang > 0) trim.back = 0.001
        if (localFront === 0 && planOverhang > 0) trim.front = 0.001
        if (Object.keys(trim).length > 0) trimPatch = trim
      } else {
        planOverhang = Math.max(localLeft, localRight, localBack, localFront)
        const trim: Partial<RoofSegmentNode['trim']> = {}
        if (localLeft === 0 && planOverhang > 0) trim.left = 0.001
        if (localRight === 0 && planOverhang > 0) trim.right = 0.001
        if (localBack === 0 && planOverhang > 0) trim.back = 0.001
        if (localFront === 0 && planOverhang > 0) trim.front = 0.001
        if (Object.keys(trim).length > 0) trimPatch = trim
      }
    }
  }

  const baseSegment = RoofSegmentNode.parse({
    roofType: type,
    roofSystem: system,
    width: segWidth,
    depth: segDepth,
    pitch,
    overhang: planOverhang,
    ...(gableOverhang !== undefined ? { gableOverhang } : {}),
    ...(trimPatch ? { trim: trimPatch } : {}),
    wallHeight,
    ...(forceZeroWallThickness ? { wallThickness: 0 } : {}),
    position: [0, 0, 0],
    ...(preserved?.fasciaFields ?? {}),
    ...(system === 'glazed' && preserved?.glazedSlots ? { slots: preserved.glazedSlots } : {}),
  })

  const slopeOverhang =
    type === 'barrel'
      ? planOverhang
      : planOverhang / (getSegmentSlopeFrame(baseSegment).cosTheta || 1)
  const segment: RoofSegmentNode = {
    ...baseSegment,
    overhang: slopeOverhang,
  }

  const roofNode = RoofNode.parse({
    name: roofName,
    parentId: hostLevel.id,
    position: [centerX, 0, centerZ],
    rotation: roofRotation,
    support: { kind: 'walls' },
    children: [segment.id],
    ...(preserved?.roofFields ?? {}),
    metadata: {
      bss,
      coveredFloorId: targetFloor.id,
    },
  })

  const segWithParent: RoofSegmentNode = { ...segment, parentId: roofNode.id }
  const currentNodes = operations.getNodes()
  const simulatedNodes: Record<string, AnyNode> = {
    ...currentNodes,
    [roofNode.id]: roofNode,
    [segWithParent.id]: segWithParent,
    [hostLevel.id]: {
      ...hostLevel,
      children: [...hostLevel.children, roofNode.id],
    },
  }

  const elevation = resolveRoofElevation(roofNode, simulatedNodes)
  const finalRoof: RoofNode = {
    ...roofNode,
    position: [centerX, elevation, centerZ],
  }

  operations.createNode(finalRoof, hostLevel.id)
  operations.createNode(segWithParent, finalRoof.id)

  if (zeroCoverOverhang) {
    clampFloorCoverRoofToLotBounds(operations, finalRoof.id, lotBounds)
  }

  if (isPascalRoofContainerLevel(hostLevel)) {
    const peak = getActiveRoofHeight(segWithParent)
    const minHeight = Math.max(elevation + wallHeight + peak, 0.2)
    if ((hostLevel.height ?? 0) < minHeight) {
      operations.updateNode(hostLevel.id, { height: Number(minHeight.toFixed(3)) })
    }
  }

  return { roofId: finalRoof.id }
}

function applyCreateRoofCore(params: {
  operations: SceneOperations
  roofName: string
  targetFloor: LevelNode
  lotBounds: LotBounds
  type: AiRoofType
  system: AiRoofSystem
  bss: RoofBssObject
  preserved?: PreservedRoofMaterials
}): { roofId: AnyNodeId } {
  const { operations, roofName, targetFloor, lotBounds, type, system, bss, preserved } = params
  const pitch = bss.pitch ?? (type === 'flat' ? 0 : 30)
  const planOverhang =
    typeof bss.overhang === 'number' ? bss.overhang : defaultOverhangForType(type)
  const wallHeight = bss.wall_height ?? 0

  const outcome = applyAgentOp(
    operations,
    createRoof,
    {
      levelId: targetFloor.id,
      roofType: type,
      roofSystem: system,
      pitch,
      overhang: planOverhang,
      wallHeight,
      name: roofName,
    },
    targetFloor.id,
  )

  const roofId = outcome.roofId as AnyNodeId
  const createdRoof = operations.getNode(roofId) as RoofNode | null
  if (!createdRoof) {
    throw new Error('Created roof could not be found.')
  }

  // Apply ridge rotation if north-south on ridge roof types
  if (isRidgeRoofType(type) && bss.ridge === 'north-south') {
    operations.updateNode(roofId, { rotation: createdRoof.rotation + Math.PI / 2 })
    for (const childId of createdRoof.children) {
      const seg = operations.getNode(childId as AnyNodeId)
      if (seg?.type === 'roof-segment') {
        operations.updateNode(seg.id, {
          width: seg.depth,
          depth: seg.width,
          position: [-seg.position[2], seg.position[1], seg.position[0]],
        })
      }
    }
  }

  // Restore preserved materials if updating, and write normalized metadata.bss
  operations.updateNode(roofId, {
    name: roofName,
    ...(preserved?.roofFields ?? {}),
    metadata: {
      ...(createdRoof.metadata ?? {}),
      bss,
      coveredFloorId: targetFloor.id,
    },
  })

  if (preserved && (Object.keys(preserved.fasciaFields).length > 0 || preserved.glazedSlots)) {
    for (const childId of createdRoof.children) {
      const seg = operations.getNode(childId as AnyNodeId)
      if (seg?.type === 'roof-segment') {
        operations.updateNode(seg.id, {
          ...preserved.fasciaFields,
          ...(system === 'glazed' && preserved.glazedSlots ? { slots: preserved.glazedSlots } : {}),
        })
      }
    }
  }

  if (bss.cover === 'floor' && (bss.overhang ?? 0) === 0) {
    clampFloorCoverRoofToLotBounds(operations, roofId, lotBounds)
  }

  return { roofId }
}

export async function handleCreateRoof(
  operations: SceneOperations,
  input: CreateRoofInput = {},
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const orderedFloors = getOrderedFloors(operations)
  const topFloor = orderedFloors.at(-1)
  if (!topFloor) {
    return toolError(
      'unknown_floor',
      'No floors exist in the active project.',
      'Call add_floor or create_project first.',
    )
  }

  const floorTarget: FloorTarget =
    input.floor ?? (topFloor.metadata?.aiArchitectRole === 'roof' ? 'roof' : topFloor.level)
  const targetFloor = resolveFloorTarget(orderedFloors, floorTarget)
  if (!targetFloor) {
    return unknownFloorError(orderedFloors, floorTarget)
  }

  const typeCheck = validateTypeAndSystem(input.type, input.system)
  if (!typeCheck.ok) return typeCheck.error
  const { type, system } = typeCheck

  let roofName: string
  if (input.name !== undefined) {
    const validatedName = validateExteriorName(input.name, 'Roof')
    if (!validatedName.ok) return validatedName.error
    roofName = validatedName.name
    const dup = findExteriorDuplicateName(operations, roofName)
    if (dup) {
      const suggested = suggestUniqueExteriorName(operations, roofName)
      return toolError(
        'duplicate_name',
        `A ${dup.kind} named "${dup.name}" already exists in this project.`,
        `Choose a unique name, such as "${suggested}".`,
      )
    }
  } else {
    roofName = generateDefaultExteriorName(operations, 'Roof')
  }

  const bssCheck = validateAndNormalizeRoofBss(input.bss, type)
  if (!bssCheck.ok) return bssCheck.error

  const lotBounds = readLotBoundsForRooms(operations)
  const resolved = resolveRoofBssRect({
    bss: bssCheck.value.bss,
    operations,
    targetFloor,
    orderedFloors,
    lotBounds,
  })
  if (!resolved.ok) return resolved.error

  const finalBss = resolved.bss
  const defaultsUsed: string[] = []
  if (input.name === undefined) defaultsUsed.push(`name = "${roofName}"`)
  if (input.floor === undefined) {
    defaultsUsed.push(`floor = ${floorTarget === 'roof' ? '"roof"' : floorTarget}`)
  }
  if (input.type === undefined) defaultsUsed.push(`type = ${type}`)
  if (input.system === undefined) defaultsUsed.push(`system = ${system}`)
  defaultsUsed.push(...bssCheck.value.defaultsUsed)

  const existingRoofsOnFloor = getAllRoofs(operations).filter(
    (r) => getRoofCoveredFloor(r, operations, orderedFloors)?.id === targetFloor.id,
  )
  const isTopVisibleFloor = targetFloor.id === topFloor.id
  const isPerSideOverhang = typeof finalBss.overhang === 'object' && finalBss.overhang !== null
  const useCoreCreateRoof =
    bssCheck.value.scopeKind === 'cover' &&
    isTopVisibleFloor &&
    existingRoofsOnFloor.length === 0 &&
    !isPerSideOverhang

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      if (useCoreCreateRoof) {
        applyCreateRoofCore({
          operations,
          roofName,
          targetFloor,
          lotBounds,
          type,
          system,
          bss: finalBss,
        })
      } else {
        buildManualRoofOnHostLevel({
          operations,
          roofName,
          targetFloor,
          orderedFloors,
          lotBounds,
          type,
          system,
          bss: finalBss,
          rect: resolved.rect,
        })
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return toolError(
        'invalid_placement',
        sanitizePascalIds(error.message),
        'Create rooms on the target floor first, or specify custom roof bounds (from / at + width + depth).',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'create_roof', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)
  const floorDesc = `over ${getFloorLabel(targetFloor)}`
  const pitchVal = finalBss.pitch ?? 0
  const overhangVal = finalBss.overhang ?? defaultOverhangForType(type)

  const lines = [
    `Created roof "${roofName}" (${type}, ${system}) ${floorDesc}: pitch ${pitchVal} deg, overhang ${formatRoofOverhang(overhangVal)}, ${resolved.scopeSummary}.`,
    `BSS: ${JSON.stringify(finalBss)}`,
  ]
  if (defaultsUsed.length > 0) {
    lines.push(`Defaults used: ${defaultsUsed.join(', ')}.`)
  }
  lines.push(formatWarningsLine(newWarningsCount))

  return toolSuccess(lines.join('\n'))
}

export async function handleUpdateRoof(
  operations: SceneOperations,
  input: UpdateRoofInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allRoofs = getAllRoofs(operations)
  const existing = findRoofByName(allRoofs, input.name)
  if (!existing) {
    return unknownRoofError(allRoofs, input.name)
  }

  const hasNewName = input.new_name !== undefined
  const hasType = input.type !== undefined
  const hasSystem = input.system !== undefined
  const hasBss = input.bss !== undefined

  if (!hasNewName && !hasType && !hasSystem && !hasBss) {
    return toolError(
      'nothing_to_update',
      'No update parameters were provided.',
      'Pass new_name, type, system, and/or bss.',
    )
  }
  if (
    hasBss &&
    isPlainObject(input.bss) &&
    Object.keys(input.bss).length === 0 &&
    !hasNewName &&
    !hasType &&
    !hasSystem
  ) {
    return toolError(
      'nothing_to_update',
      'bss object is empty and no other update parameters were provided.',
      'Pass new_name, type, system, and/or at least one bss key.',
    )
  }

  const existingName = existing.name ?? 'Roof'
  let nextName = existingName
  if (hasNewName) {
    const validatedName = validateExteriorName(input.new_name!, 'Roof')
    if (!validatedName.ok) return validatedName.error
    nextName = validatedName.name
    if (normalizeName(nextName) !== normalizeName(existingName)) {
      const dup = findExteriorDuplicateName(operations, nextName, existing.id)
      if (dup) {
        const suggested = suggestUniqueExteriorName(operations, nextName, existing.id)
        return toolError(
          'duplicate_name',
          `A ${dup.kind} named "${dup.name}" already exists in this project.`,
          `Choose a unique name, such as "${suggested}".`,
        )
      }
    }
  }

  const orderedFloors = getOrderedFloors(operations)
  const lotBounds = readLotBoundsForRooms(operations)
  const coveredFloor = getRoofCoveredFloor(existing, operations, orderedFloors)
  if (!coveredFloor) {
    return toolError(
      'unknown_floor',
      `Roof "${existingName}" is not attached to a valid floor.`,
      'Check the project floor structure.',
    )
  }

  const reconciled = reconcileRoofBss({
    roof: existing,
    operations,
    coveredFloor,
    orderedFloors,
    lotBounds,
  })

  const nextTypeInput = hasType ? input.type : reconciled.type
  const nextSystemInput = hasSystem ? input.system : reconciled.system
  const typeCheck = validateTypeAndSystem(nextTypeInput, nextSystemInput)
  if (!typeCheck.ok) return typeCheck.error
  const { type: nextType, system: nextSystem } = typeCheck

  // When changing between flat and sloped without passing a new bss, adjust default pitch/overhang if still at old defaults
  let rawNextBss: unknown
  if (hasBss) {
    rawNextBss = input.bss
  } else {
    const nextCopy: RoofBssObject = { ...reconciled.bss }
    if (hasType) {
      if (nextType === 'flat') {
        nextCopy.pitch = 0
        if (reconciled.type !== 'flat' && nextCopy.overhang === 0.6) {
          nextCopy.overhang = 0.3
        }
      } else if (reconciled.type === 'flat') {
        if (nextCopy.pitch === 0) nextCopy.pitch = 30
        if (nextCopy.overhang === 0.3) nextCopy.overhang = 0.6
      }
    }
    rawNextBss = nextCopy
  }

  const bssCheck = validateAndNormalizeRoofBss(rawNextBss, nextType, {
    allowStripRidge: !hasBss,
  })
  if (!bssCheck.ok) return bssCheck.error

  const resolved = resolveRoofBssRect({
    bss: bssCheck.value.bss,
    operations,
    targetFloor: coveredFloor,
    orderedFloors,
    lotBounds,
  })
  if (!resolved.ok) return resolved.error

  const finalBss = resolved.bss
  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      if (!hasType && !hasSystem && !hasBss) {
        operations.updateNode(existing.id, { name: nextName })
        return
      }

      const nodes = operations.getNodes() as Readonly<Record<string, AnyNode>>
      const preserved = extractPreservedRoofMaterials(existing, nodes)

      const otherRoofsOnFloor = getAllRoofs(operations).filter(
        (r) =>
          r.id !== existing.id &&
          getRoofCoveredFloor(r, operations, orderedFloors)?.id === coveredFloor.id,
      )
      const isTopVisibleFloor = coveredFloor.id === orderedFloors.at(-1)?.id
      const isPerSideOverhang = typeof finalBss.overhang === 'object' && finalBss.overhang !== null
      const useCoreCreateRoof =
        bssCheck.value.scopeKind === 'cover' &&
        isTopVisibleFloor &&
        otherRoofsOnFloor.length === 0 &&
        !isPerSideOverhang

      operations.deleteNode(existing.id, true)

      if (useCoreCreateRoof) {
        applyCreateRoofCore({
          operations,
          roofName: nextName,
          targetFloor: coveredFloor,
          lotBounds,
          type: nextType,
          system: nextSystem,
          bss: finalBss,
          preserved,
        })
      } else {
        buildManualRoofOnHostLevel({
          operations,
          roofName: nextName,
          targetFloor: coveredFloor,
          orderedFloors,
          lotBounds,
          type: nextType,
          system: nextSystem,
          bss: finalBss,
          rect: resolved.rect,
          preserved,
        })
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return toolError(
        'invalid_placement',
        sanitizePascalIds(error.message),
        'Adjust the updated roof parameters and try again.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'update_roof', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)
  const nameChangePart =
    hasNewName && normalizeName(nextName) !== normalizeName(existingName)
      ? `"${existingName}" -> "${nextName}"`
      : `"${nextName}"`

  return toolSuccess(
    [
      `Updated roof ${nameChangePart} (${nextType}, ${nextSystem}) over ${getFloorLabel(coveredFloor)}: pitch ${finalBss.pitch ?? 0} deg, overhang ${formatRoofOverhang(finalBss.overhang ?? defaultOverhangForType(nextType))}, ${resolved.scopeSummary}.`,
      `BSS: ${JSON.stringify(finalBss)}`,
      formatWarningsLine(newWarningsCount),
    ].join('\n'),
  )
}

export async function handleRemoveRoof(
  operations: SceneOperations,
  input: RemoveRoofInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  const allRoofs = getAllRoofs(operations)
  const target = findRoofByName(allRoofs, input.name)
  if (!target) {
    return unknownRoofError(allRoofs, input.name)
  }

  const orderedFloors = getOrderedFloors(operations)
  const coveredFloor = getRoofCoveredFloor(target, operations, orderedFloors)
  const floorDesc = coveredFloor ? `over ${getFloorLabel(coveredFloor)}` : 'from project'

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  runScopedHistoryStep(operations, () => {
    const parentId = target.parentId as AnyNodeId | null
    operations.deleteNode(target.id, true)
    if (parentId) {
      const parentLevel = operations.getNode(parentId)
      if (parentLevel?.type === 'level' && isPascalRoofContainerLevel(parentLevel)) {
        const remainingChildren = operations.getChildren(parentLevel.id)
        if (remainingChildren.length === 0) {
          operations.deleteNode(parentLevel.id, true)
        }
      }
    }
  })

  const saveErr = await saveDraftOrRollback(operations, 'remove_roof', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  return toolSuccess(
    [`Removed roof "${target.name}" from ${floorDesc}.`, formatWarningsLine(newWarningsCount)].join(
      '\n',
    ),
  )
}

export async function handleListRoofs(
  operations: SceneOperations,
  _input: ListRoofsInput = {},
): Promise<ToolResult> {
  const active = operations.getActiveScene()
  if (!active) {
    return noActiveProjectError()
  }

  const roofs = getAllRoofs(operations).sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  if (roofs.length === 0) {
    return toolSuccess(`No roofs in "${active.name}" yet. Call create_roof to add one.`)
  }

  const orderedFloors = getOrderedFloors(operations)
  const lotBounds = readLotBoundsForRooms(operations)
  const lines = [`${roofs.length} ${roofs.length === 1 ? 'roof' : 'roofs'} in "${active.name}":`]

  for (const roof of roofs) {
    const coveredFloor = getRoofCoveredFloor(roof, operations, orderedFloors)
    const floorLabel = coveredFloor ? getFloorLabel(coveredFloor) : 'floor 0'
    const reconciled = reconcileRoofBss({
      roof,
      operations,
      coveredFloor,
      orderedFloors,
      lotBounds,
    })
    const pitchPart = reconciled.type === 'flat' ? '' : `, pitch ${reconciled.pitch} deg`
    lines.push(
      `- "${roof.name}" (${reconciled.type}, ${reconciled.system}) over ${floorLabel}: ${formatNumber(roundToGrid(reconciled.width))} x ${formatNumber(roundToGrid(reconciled.depth))} m${pitchPart}, overhang ${formatRoofOverhang(reconciled.overhang)}, ${reconciled.scopeSummary}`,
    )
    lines.push(`  bss: ${JSON.stringify(reconciled.bss)}`)
  }

  return toolSuccess(lines.join('\n'))
}

export function registerRoofTools(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'create_roof',
    {
      title: 'Create roof',
      description:
        'Create a roof covering an entire floor, a single room or light well, or a custom rectangular region using RoofBssObject.',
      inputSchema: z.object({
        name: z.string().optional().describe('Optional unique roof name. Defaults to "Roof <n>".'),
        floor: z
          .union([z.number().int(), z.literal('roof')])
          .optional()
          .describe('Target floor covered by this roof. Defaults to the topmost floor.'),
        type: z
          .enum(ROOF_TYPES)
          .optional()
          .describe(
            'Roof shape: "flat" (default), "gable", "hip", "shed", "mansard", or "barrel".',
          ),
        system: z
          .enum(ROOF_SYSTEMS)
          .optional()
          .describe('Roof system: "standard" (default) or "glazed" (gable/shed/barrel only).'),
        bss: RoofBssInputSchema.optional().describe(
          'Roof placement and geometry BSS (cover/over/from/<side>_of/at, pitch, overhang, ridge, wall_height). Defaults to {"cover":"floor"}.',
        ),
      }),
    },
    async (args) => handleCreateRoof(operations, args),
  )

  server.registerTool(
    'update_roof',
    {
      title: 'Update roof',
      description:
        'Rename a roof, change its type/system, or replace its full BSS configuration (PUT semantics) while preserving painted materials.',
      inputSchema: z.object({
        name: z.string().describe('Existing roof name (case-insensitive).'),
        new_name: z.string().optional().describe('Optional new unique roof name.'),
        type: z.enum(ROOF_TYPES).optional().describe('Optional new roof shape.'),
        system: z.enum(ROOF_SYSTEMS).optional().describe('Optional new roof system.'),
        bss: RoofBssInputSchema.optional().describe(
          'Full RoofBssObject replacing the previous BSS (PUT).',
        ),
      }),
    },
    async (args) => handleUpdateRoof(operations, args),
  )

  server.registerTool(
    'remove_roof',
    {
      title: 'Remove roof',
      description: 'Remove a named roof from the active project.',
      inputSchema: z.object({
        name: z.string().describe('Name of the roof to remove (case-insensitive).'),
      }),
    },
    async (args) => handleRemoveRoof(operations, args),
  )

  server.registerTool(
    'list_roofs',
    {
      title: 'List roofs',
      description:
        'List all roofs in the active project with their covered floor, type/system, dimensions, and reconciled BSS.',
      inputSchema: z.object({}),
    },
    async () => handleListRoofs(operations, {}),
  )
}
