import type { McpServer } from '@modelcontextprotocol/server'
import {
  containsPoint,
  getWallZoneSpans,
  MATERIAL_CATEGORIES,
  MATERIAL_SURFACES,
  type MaterialCategory,
  type MaterialSurface,
  nodeSlotDeclarations,
  planWallPaint,
} from '@pascal-app/core'
import {
  exactColorMaterial,
  nearestLibraryMaterials,
  paint,
  requireMaterialRef,
  type SceneChanges,
  searchMaterials,
} from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  isGlazedRoofSegment,
  type RoofNode,
  type RoofSegmentNode,
  type SceneMaterial,
  type SceneMaterialId,
  type SlabNode,
  type StairNode,
  type WallFace,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolErrorResult, type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatWarningsLine } from '../../helpers/units'
import {
  FORBIDDEN_DIRECTION_RE,
  getAllStairs,
  invalidDirectionError,
} from '../cross-floor/placement'
import { noActiveProjectError, saveDraftOrRollback } from '../floors/helpers'
import { findOpeningByName, getAllOpenings, type OpeningNode } from '../openings/helpers'
import { checkDesignGeometry, countNewWarnings } from '../read-check/geometry-check'
import { isPlainObject, polygonBounds } from '../rooms/bss'
import { findRoomByName, getAllProjectRooms, runScopedHistoryStep } from '../rooms/helpers'
import {
  type FenceEntry,
  getAllFences,
  getAllRoofs,
  isFenceWall,
  normalizeLibraryMaterialRef,
  sanitizePascalIds,
  stripLibraryPrefix,
} from './helpers'

export type SearchMaterialsInput = {
  query?: string
  category?: MaterialCategory | string
  surface?: MaterialSurface | string
  limit?: number
}

export const SET_MATERIAL_SURFACES = [
  'exterior',
  'interior',
  'both',
  'walls',
  'floor',
  'ceiling',
] as const
export type SetMaterialSurface = (typeof SET_MATERIAL_SURFACES)[number]

export const SET_MATERIAL_PARTS = [
  'all',
  'frame',
  'panel',
  'infill',
  'base',
  'top',
  'edge',
  'wall',
  'fascia',
] as const
export type SetMaterialPart = (typeof SET_MATERIAL_PARTS)[number]

export type SetMaterialInput = {
  targets: string[]
  surface?: SetMaterialSurface | string
  part?: SetMaterialPart | string
  material?: string
  color?: string
  reset?: boolean
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const WALL_TARGET_RE = /^(.+?)\s*\/\s*([a-z-]+)\s+wall$/i

type SearchResultItem = {
  ref: string
  label: string
  kind: string
  surfaces: string[]
  color?: string
}

type SearchGroup = {
  results: SearchResultItem[]
  more?: number
  next?: number
}

export async function handleSearchMaterials(
  operations: SceneOperations,
  input: SearchMaterialsInput = {},
): Promise<ToolResult> {
  if (input.category !== undefined) {
    if (
      typeof input.category !== 'string' ||
      !MATERIAL_CATEGORIES.includes(input.category as MaterialCategory)
    ) {
      return toolError(
        'invalid_parameter',
        `Invalid category "${String(input.category)}".`,
        `Use one of: ${MATERIAL_CATEGORIES.join(', ')}.`,
      )
    }
  }

  if (input.surface !== undefined) {
    if (
      typeof input.surface !== 'string' ||
      !MATERIAL_SURFACES.includes(input.surface as MaterialSurface)
    ) {
      return toolError(
        'invalid_parameter',
        `Invalid surface "${String(input.surface)}".`,
        `Use one of: ${MATERIAL_SURFACES.join(', ')}.`,
      )
    }
  }

  const limit = input.limit ?? 20
  if (
    input.limit !== undefined &&
    (typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 50)
  ) {
    return toolError(
      'invalid_parameter',
      `Invalid limit "${String(input.limit)}".`,
      'Pass limit as an integer between 1 and 50 (default 20).',
    )
  }

  const queryText = input.query?.trim() ?? ''
  const nodes = operations.getActiveScene() ? operations.getNodes() : {}
  const collected: SearchResultItem[] = []
  let offset = 0
  let total = 0

  while (collected.length < limit) {
    const outcome = searchMaterials(
      nodes,
      {
        queries: [
          {
            ...(queryText ? { query: queryText } : {}),
            ...(input.category ? { kind: input.category as MaterialCategory } : {}),
            ...(input.surface ? { surface: input.surface as MaterialSurface } : {}),
            offset,
          },
        ],
      },
      { activeLevelId: null },
    )
    const groups = (outcome.result as { groups: SearchGroup[] }).groups
    const group = groups[0]
    if (!group || group.results.length === 0) break

    if (offset === 0) {
      total = group.results.length + (group.more ?? 0)
    }
    for (const item of group.results) {
      collected.push(item)
      if (collected.length >= limit) break
    }
    if (group.next === undefined || collected.length >= limit) break
    offset = group.next
  }

  if (collected.length === 0) {
    const scope = [
      queryText ? `"${queryText}"` : null,
      input.category ? `in category "${input.category}"` : null,
      input.surface ? `for surface "${input.surface}"` : null,
    ]
      .filter(Boolean)
      .join(' ')
    return toolSuccess(
      `No materials matched${scope ? ` ${scope}` : ''}. Try a broader query or use set_material with color: "#rrggbb".`,
    )
  }

  const shown = collected.slice(0, limit)
  const effectiveTotal = Math.max(total, shown.length)
  const header = queryText
    ? `${effectiveTotal} ${effectiveTotal === 1 ? 'material' : 'materials'} matched "${queryText}" (showing ${shown.length} of ${effectiveTotal}):`
    : input.category
      ? `${effectiveTotal} ${effectiveTotal === 1 ? 'material' : 'materials'} in category "${input.category}" (showing ${shown.length} of ${effectiveTotal}):`
      : `${effectiveTotal} materials in library (showing ${shown.length} of ${effectiveTotal}):`

  const lines = shown.map((item) => {
    const id = stripLibraryPrefix(item.ref)
    const surfacesText = item.surfaces.length > 0 ? item.surfaces.join(', ') : 'all'
    const colorPart = item.color ? ` | preview: ${item.color}` : ''
    return `- ${id} | ${item.label} [${item.kind}] | surfaces: ${surfacesText}${colorPart}`
  })

  return toolSuccess([header, ...lines].join('\n'))
}

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

function sceneChangesToPatches(changes: SceneChanges): Patch[] {
  return [
    ...(changes.materials ?? []).map((material) => ({ op: 'upsert_material' as const, material })),
    ...(changes.create ?? []).map(({ node, parentId }) => ({
      op: 'create' as const,
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    ...(changes.update ?? []).map(({ id, data }) => ({
      op: 'update' as const,
      id: id as AnyNodeId,
      data,
    })),
    ...(changes.delete ?? []).map((id) => ({
      op: 'delete' as const,
      id: id as AnyNodeId,
      cascade: true,
    })),
  ]
}

function getRoomSideWalls(
  room: ZoneNode,
  side: 'north' | 'south' | 'east' | 'west',
  levelWalls: readonly WallNode[],
): WallNode[] {
  const b = polygonBounds(room.polygon)
  const eps = 1e-2
  const axis: 'H' | 'V' = side === 'north' || side === 'south' ? 'H' : 'V'
  const coord =
    side === 'north' ? b.minZ : side === 'south' ? b.maxZ : side === 'west' ? b.minX : b.maxX
  const edgeMin = axis === 'H' ? b.minX : b.minZ
  const edgeMax = axis === 'H' ? b.maxX : b.maxZ

  return levelWalls.filter((w) => {
    if (isFenceWall(w) || Math.abs(w.curveOffset ?? 0) > 1e-3) return false
    const isSameLine =
      axis === 'H'
        ? Math.abs(w.start[1] - coord) <= eps &&
          Math.abs(w.end[1] - coord) <= eps &&
          Math.abs(w.end[0] - w.start[0]) > 1e-3
        : Math.abs(w.start[0] - coord) <= eps &&
          Math.abs(w.end[0] - coord) <= eps &&
          Math.abs(w.end[1] - w.start[1]) > 1e-3
    if (!isSameLine) return false
    const a = axis === 'H' ? w.start[0] : w.start[1]
    const c = axis === 'H' ? w.end[0] : w.end[1]
    const wMin = Math.min(a, c)
    const wMax = Math.max(a, c)
    return wMax > edgeMin + 1e-3 && wMin < edgeMax - 1e-3
  })
}

function determineInwardWallFace(wall: WallNode, room: ZoneNode): WallFace | null {
  const spans = getWallZoneSpans(wall, [room])
  if (spans.length > 0) {
    return spans[0]!.face
  }

  // Fallback geometric normal probe when wall isn't listed in boundaryWallIds
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const len = Math.hypot(dx, dz)
  if (len < 1e-6 || room.polygon.length < 3) return null
  // Face 'a' is left of start -> end: normal (-dz/len, dx/len) in (x, z)
  const nx = -dz / len
  const nz = dx / len
  const midX = (wall.start[0] + wall.end[0]) / 2
  const midZ = (wall.start[1] + wall.end[1]) / 2
  const poly = [{ outer: room.polygon, holes: room.holes ?? [] }]
  const leftIn = containsPoint(poly, [midX + nx * 0.05, midZ + nz * 0.05])
  const rightIn = containsPoint(poly, [midX - nx * 0.05, midZ - nz * 0.05])
  if (leftIn && !rightIn) return 'a'
  if (rightIn && !leftIn) return 'b'
  return null
}

function getAllWallEdgesTouchingRoom(room: ZoneNode, levelWalls: readonly WallNode[]): WallNode[] {
  const result = new Map<string, WallNode>()
  for (const wallId of room.boundaryWallIds ?? []) {
    const w = levelWalls.find((candidate) => candidate.id === wallId && !isFenceWall(candidate))
    if (w) result.set(w.id, w)
  }
  for (const wall of levelWalls) {
    if (isFenceWall(wall) || result.has(wall.id)) continue
    if (determineInwardWallFace(wall, room) !== null) {
      result.set(wall.id, wall)
    }
  }
  return [...result.values()]
}

function isOutdoorZone(zone: ZoneNode): boolean {
  return (
    zone.hasCeiling === false ||
    (isPlainObject(zone.metadata) &&
      isPlainObject(zone.metadata.bss) &&
      zone.metadata.bss.outdoor === true)
  )
}

function resolveRoomFloorPlate(
  room: ZoneNode,
  nodes: Readonly<Record<string, AnyNode>>,
): SlabNode | undefined {
  const slabs = Object.values(nodes).filter(
    (n): n is SlabNode =>
      n.type === 'slab' && n.parentId === room.parentId && !!n.zoneIds?.includes(room.id),
  )
  return slabs.find((s) => s.plateRole !== 'base') ?? slabs[0]
}

type PaintAction = (
  operations: SceneOperations,
  ref: string | undefined,
  materialsMap: Record<SceneMaterialId, SceneMaterial>,
  paintFinishArg: { material?: string; color?: string; exact?: boolean; erase?: true },
) => void

type ResolvedTargetPlan = {
  displayName: string
  detailLabel: string
  apply: PaintAction
}

function applyPaintOpToTarget(
  operations: SceneOperations,
  nodeIds: string[],
  role: string | undefined,
  materialsMap: Record<SceneMaterialId, SceneMaterial>,
  paintFinishArg: { material?: string; color?: string; exact?: boolean; erase?: true },
): void {
  const outcome = paint(
    operations.getNodes(),
    {
      targets: nodeIds,
      ...(role !== undefined ? { role } : {}),
      ...paintFinishArg,
    },
    { activeLevelId: null, materials: materialsMap },
  )
  const changes = outcome.changes
  if (!changes) return
  for (const mat of changes.materials ?? []) {
    materialsMap[mat.id as SceneMaterialId] = mat
  }
  const patches = sceneChangesToPatches(changes)
  if (patches.length > 0) {
    operations.applyPatch(patches)
  }
}

function applyPlanWallPaint(
  operations: SceneOperations,
  wallId: AnyNodeId,
  role: { kind: 'room-face'; zoneId: string; face: WallFace } | { kind: 'slot'; slotId: string },
  ref: string | undefined,
): void {
  const nodes = operations.getNodes()
  const wall = nodes[wallId]
  if (wall?.type !== 'wall') return
  const updates = planWallPaint(nodes, wall, role, ref)
  const patches: Patch[] = Object.entries(updates).map(([id, updatedNode]) => ({
    op: 'update',
    id: id as AnyNodeId,
    data: updatedNode,
  }))
  if (patches.length > 0) {
    operations.applyPatch(patches)
  }
}

function collectPaintableTargetNames(operations: SceneOperations): string[] {
  const names: string[] = []
  for (const r of getAllProjectRooms(operations)) names.push(r.name)
  for (const o of getAllOpenings(operations)) if (o.name) names.push(o.name)
  for (const rf of getAllRoofs(operations)) if (rf.name) names.push(rf.name)
  for (const f of getAllFences(operations)) if (f.node.name) names.push(f.node.name)
  for (const s of getAllStairs(operations)) if (s.name) names.push(s.name)
  return names
}

function resolveSingleTarget(params: {
  rawTarget: string
  surface?: SetMaterialSurface
  part?: SetMaterialPart
  operations: SceneOperations
  rooms: readonly ZoneNode[]
  openings: readonly OpeningNode[]
  roofs: readonly RoofNode[]
  fences: readonly FenceEntry[]
  stairs: readonly StairNode[]
}): { ok: true; plan: ResolvedTargetPlan } | { ok: false; error: ToolErrorResult } {
  const { rawTarget, surface, part, operations, rooms, openings, roofs, fences, stairs } = params
  const trimmed = rawTarget.trim()
  const nodes = operations.getNodes() as Readonly<Record<string, AnyNode>>

  // 1. "<room> / <side> wall"
  const wallMatch = WALL_TARGET_RE.exec(trimmed)
  if (wallMatch) {
    const roomQuery = wallMatch[1]!.trim()
    const rawSide = wallMatch[2]!.toLowerCase()
    if (FORBIDDEN_DIRECTION_RE.test(rawSide)) {
      return { ok: false, error: invalidDirectionError(rawSide) }
    }
    if (rawSide !== 'north' && rawSide !== 'south' && rawSide !== 'east' && rawSide !== 'west') {
      return {
        ok: false,
        error: toolError(
          'invalid_direction',
          `Invalid wall direction "${rawSide}" in "${trimmed}".`,
          'Use only cardinal directions: north, south, east, west.',
        ),
      }
    }
    const room = findRoomByName(rooms, roomQuery)
    if (!room) {
      const closest = findClosestNames(
        roomQuery,
        rooms.map((r) => r.name),
      )
      return {
        ok: false,
        error: toolError(
          'unknown_name',
          `No room has the name "${roomQuery}".`,
          closest.length > 0
            ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
            : 'Call list_rooms to see available room names.',
        ),
      }
    }
    if (part !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"part" is not valid when painting a wall ("${room.name} / ${rawSide} wall").`,
          'Use surface: "exterior", "interior", or "both" instead of part.',
        ),
      }
    }
    if (
      surface !== undefined &&
      surface !== 'exterior' &&
      surface !== 'interior' &&
      surface !== 'both'
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid surface "${surface}" for wall "${room.name} / ${rawSide} wall".`,
          'Use surface: "exterior", "interior", or "both".',
        ),
      }
    }

    const levelWalls = operations.findNodes({
      type: 'wall',
      parentId: room.parentId as AnyNodeId | null,
    }) as WallNode[]
    const enclosedLevelRooms = rooms.filter(
      (r) => r.parentId === room.parentId && !isOutdoorZone(r),
    )
    const sideWalls = getRoomSideWalls(room, rawSide, levelWalls)
    if (sideWalls.length === 0) {
      return {
        ok: false,
        error: toolError(
          'target_not_found',
          `No physical wall exists on "${room.name} / ${rawSide}".`,
          'Check the floor plan with view_plan and choose a side with a wall.',
        ),
      }
    }

    const wallFaces = sideWalls.map((wall) => {
      const inward = determineInwardWallFace(wall, room) ?? 'a'
      const outward: WallFace = inward === 'a' ? 'b' : 'a'
      const otherSpans = getWallZoneSpans(wall, enclosedLevelRooms).filter(
        (s) => s.face === outward && s.zoneId !== room.id,
      )
      const isShared = otherSpans.length > 0
      return { wall, inward, outward, isShared }
    })

    const hasShared = wallFaces.some((wf) => wf.isShared)
    const effectiveSurface: 'exterior' | 'interior' | 'both' =
      (surface as 'exterior' | 'interior' | 'both' | undefined) ?? (hasShared ? 'interior' : 'both')

    if (effectiveSurface === 'exterior') {
      const extWalls = wallFaces.filter((wf) => !wf.isShared)
      if (extWalls.length === 0) {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Wall "${room.name} / ${rawSide} wall" is an interior partition wall and has no exterior face.`,
            'Use surface: "interior" or "both" for an interior partition wall.',
          ),
        }
      }
      return {
        ok: true,
        plan: {
          displayName: `${room.name} / ${rawSide} wall`,
          detailLabel: 'exterior',
          apply: (ops, _ref, materialsMap, paintFinishArg) => {
            for (const wf of extWalls) {
              applyPaintOpToTarget(ops, [wf.wall.id], wf.outward, materialsMap, paintFinishArg)
            }
          },
        },
      }
    }

    if (effectiveSurface === 'interior') {
      return {
        ok: true,
        plan: {
          displayName: `${room.name} / ${rawSide} wall`,
          detailLabel: 'interior',
          apply: (ops, ref) => {
            for (const wf of wallFaces) {
              applyPlanWallPaint(
                ops,
                wf.wall.id,
                { kind: 'room-face', zoneId: room.id, face: wf.inward },
                ref,
              )
            }
          },
        },
      }
    }

    return {
      ok: true,
      plan: {
        displayName: `${room.name} / ${rawSide} wall`,
        detailLabel: 'both',
        apply: (ops, _ref, materialsMap, paintFinishArg) => {
          applyPaintOpToTarget(
            ops,
            sideWalls.map((w) => w.id),
            undefined,
            materialsMap,
            paintFinishArg,
          )
        },
      },
    }
  }

  // 2. Room
  const room = findRoomByName(rooms, trimmed)
  if (room) {
    if (part !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"part" is not valid when painting room "${room.name}".`,
          'Use surface: "walls", "exterior", "floor", or "ceiling" instead of part.',
        ),
      }
    }
    const effSurface = surface ?? 'walls'
    if (
      effSurface !== 'walls' &&
      effSurface !== 'exterior' &&
      effSurface !== 'floor' &&
      effSurface !== 'ceiling'
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid surface "${effSurface}" for room "${room.name}".`,
          'Use surface: "walls", "exterior", "floor", or "ceiling".',
        ),
      }
    }

    if (effSurface === 'floor') {
      if (room.hasFloor === false) {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Room "${room.name}" has no floor to paint.`,
            'Choose another room or surface: "walls" / "exterior".',
          ),
        }
      }
      const plate = resolveRoomFloorPlate(room, nodes)
      return {
        ok: true,
        plan: {
          displayName: room.name,
          detailLabel: 'floor',
          apply: (ops, ref, materialsMap, paintFinishArg) => {
            const currentRoom = ops.getNode(room.id) as ZoneNode | null
            if (currentRoom) {
              const nextFloor = { ...(currentRoom.floor ?? {}) }
              if (ref) nextFloor.finish = ref
              else delete nextFloor.finish
              ops.updateNode(room.id, { floor: nextFloor })
            }
            if (plate && plate.plateRole !== 'base' && plate.zoneIds?.length === 1) {
              applyPaintOpToTarget(ops, [plate.id], 'surface', materialsMap, paintFinishArg)
            }
          },
        },
      }
    }

    if (effSurface === 'ceiling') {
      if (room.hasCeiling === false) {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Room "${room.name}" has no ceiling (outdoor space).`,
            'Use surface: "floor", "walls", or "exterior" for outdoor spaces.',
          ),
        }
      }
      const ceiling = Object.values(nodes).find(
        (n): n is CeilingNode =>
          n.type === 'ceiling' && n.parentId === room.parentId && n.zoneId === room.id,
      )
      if (!ceiling) {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Room "${room.name}" has no ceiling node yet.`,
            'Ensure the room is enclosed or use surface: "walls" / "floor".',
          ),
        }
      }
      return {
        ok: true,
        plan: {
          displayName: room.name,
          detailLabel: 'ceiling',
          apply: (ops, _ref, materialsMap, paintFinishArg) => {
            applyPaintOpToTarget(ops, [ceiling.id], 'surface', materialsMap, paintFinishArg)
          },
        },
      }
    }

    const levelWalls = operations.findNodes({
      type: 'wall',
      parentId: room.parentId as AnyNodeId | null,
    }) as WallNode[]
    const roomWalls = getAllWallEdgesTouchingRoom(room, levelWalls)

    if (effSurface === 'walls') {
      const wallFaces = roomWalls
        .map((wall) => ({ wall, face: determineInwardWallFace(wall, room) }))
        .filter((wf): wf is { wall: WallNode; face: WallFace } => wf.face !== null)
      if (wallFaces.length === 0) {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Room "${room.name}" has no enclosing walls to paint.`,
            'Use surface: "floor" for open outdoor spaces without walls.',
          ),
        }
      }
      return {
        ok: true,
        plan: {
          displayName: room.name,
          detailLabel: 'walls',
          apply: (ops, ref) => {
            for (const wf of wallFaces) {
              applyPlanWallPaint(
                ops,
                wf.wall.id,
                { kind: 'room-face', zoneId: room.id, face: wf.face },
                ref,
              )
            }
          },
        },
      }
    }

    // effSurface === 'exterior'
    const enclosedLevelRooms = rooms.filter(
      (r) => r.parentId === room.parentId && !isOutdoorZone(r),
    )
    const extWalls = roomWalls
      .map((wall) => {
        const inward = determineInwardWallFace(wall, room)
        if (!inward) return null
        const outward: WallFace = inward === 'a' ? 'b' : 'a'
        const otherSpans = getWallZoneSpans(wall, enclosedLevelRooms).filter(
          (s) => s.face === outward && s.zoneId !== room.id,
        )
        return otherSpans.length === 0 ? { wall, outward } : null
      })
      .filter((entry): entry is { wall: WallNode; outward: WallFace } => entry !== null)

    if (extWalls.length === 0) {
      return {
        ok: false,
        error: toolError(
          'target_not_found',
          `Room "${room.name}" is completely interior and has no exterior walls.`,
          'Use surface: "walls", "floor", or "ceiling" for interior rooms.',
        ),
      }
    }

    return {
      ok: true,
      plan: {
        displayName: room.name,
        detailLabel: 'exterior',
        apply: (ops, _ref, materialsMap, paintFinishArg) => {
          for (const ew of extWalls) {
            applyPaintOpToTarget(ops, [ew.wall.id], ew.outward, materialsMap, paintFinishArg)
          }
        },
      },
    }
  }

  // 3. Opening (DoorNode / WindowNode)
  const opening = findOpeningByName(openings, trimmed)
  if (opening) {
    if (surface !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"surface" is not valid for opening "${opening.name}".`,
          'Use part: "all", "frame", or "panel" (doors only) instead of surface.',
        ),
      }
    }
    const effPart = part ?? 'all'
    if (effPart !== 'all' && effPart !== 'frame' && effPart !== 'panel') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid part "${effPart}" for opening "${opening.name}".`,
          opening.type === 'door'
            ? 'Use part: "all", "frame", or "panel".'
            : 'Use part: "all" or "frame" for windows.',
        ),
      }
    }
    if (opening.type === 'window' && effPart === 'panel') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `part: "panel" only applies to doors, not window "${opening.name}".`,
          'Use part: "all" or "frame" for windows.',
        ),
      }
    }

    return {
      ok: true,
      plan: {
        displayName: opening.name ?? trimmed,
        detailLabel: effPart,
        apply: (ops, _ref, materialsMap, paintFinishArg) => {
          applyPaintOpToTarget(
            ops,
            [opening.id],
            effPart === 'all' ? undefined : effPart,
            materialsMap,
            paintFinishArg,
          )
        },
      },
    }
  }

  // 4. Roof
  const key = normalizeName(trimmed)
  const roof = roofs.find((r) => typeof r.name === 'string' && normalizeName(r.name) === key)
  if (roof) {
    if (surface !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"surface" is not valid for roof "${roof.name}".`,
          'Use part: "top", "edge", "wall", or "fascia" instead of surface.',
        ),
      }
    }
    const effPart = part ?? 'top'
    if (effPart !== 'top' && effPart !== 'edge' && effPart !== 'wall' && effPart !== 'fascia') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid part "${effPart}" for roof "${roof.name}".`,
          'Use part: "top", "edge", "wall", or "fascia".',
        ),
      }
    }

    const segments = roof.children
      .map((id) => nodes[id])
      .filter((n): n is RoofSegmentNode => n?.type === 'roof-segment')
    const allGlazed = segments.length > 0 && segments.every(isGlazedRoofSegment)

    if (allGlazed) {
      if (effPart === 'fascia') {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Glazed roof "${roof.name}" has no fascia part.`,
            'Omit part or use part: "top" (glass), "edge", or "wall" (frame).',
          ),
        }
      }
      const role =
        part === undefined ? undefined : effPart === 'top' ? 'glazing-glass' : 'glazing-frame'
      return {
        ok: true,
        plan: {
          displayName: roof.name ?? trimmed,
          detailLabel: part === undefined ? 'all' : effPart,
          apply: (ops, _ref, materialsMap, paintFinishArg) => {
            applyPaintOpToTarget(ops, [roof.id], role, materialsMap, paintFinishArg)
          },
        },
      }
    }

    return {
      ok: true,
      plan: {
        displayName: roof.name ?? trimmed,
        detailLabel: effPart,
        apply: (ops, _ref, materialsMap, paintFinishArg) => {
          applyPaintOpToTarget(ops, [roof.id], effPart, materialsMap, paintFinishArg)
        },
      },
    }
  }

  // 5. Fence / Railing
  const fence = fences.find(
    (f) => typeof f.node.name === 'string' && normalizeName(f.node.name) === key,
  )
  if (fence) {
    if (surface !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"surface" is not valid for fence/railing "${fence.node.name}".`,
          'Use part: "all", "frame", "infill", or "base" instead of surface.',
        ),
      }
    }
    const effPart = part ?? 'all'
    if (effPart !== 'all' && effPart !== 'frame' && effPart !== 'infill' && effPart !== 'base') {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `Invalid part "${effPart}" for fence/railing "${fence.node.name}".`,
          'Use part: "all", "frame", "infill", or "base".',
        ),
      }
    }

    if (fence.kind === 'wall') {
      if (effPart !== 'all') {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Solid wall fence "${fence.node.name}" has no separate "${effPart}" part.`,
            'Omit part or use part: "all" to paint both faces of the boundary wall.',
          ),
        }
      }
      return {
        ok: true,
        plan: {
          displayName: fence.node.name ?? trimmed,
          detailLabel: 'all',
          apply: (ops, _ref, materialsMap, paintFinishArg) => {
            applyPaintOpToTarget(ops, [fence.node.id], 'a', materialsMap, paintFinishArg)
            applyPaintOpToTarget(ops, [fence.node.id], 'b', materialsMap, paintFinishArg)
          },
        },
      }
    }

    if (fence.kind === 'railing') {
      if (effPart === 'base') {
        return {
          ok: false,
          error: toolError(
            'target_not_found',
            `Railing "${fence.node.name}" has no base kickboard.`,
            'Use part: "all", "frame", or "infill".',
          ),
        }
      }
      const roles =
        effPart === 'all'
          ? ['railing-frame', 'railing-infill']
          : effPart === 'frame'
            ? ['railing-frame']
            : ['railing-infill']
      return {
        ok: true,
        plan: {
          displayName: fence.node.name ?? trimmed,
          detailLabel: effPart,
          apply: (ops, _ref, materialsMap, paintFinishArg) => {
            for (const role of roles) {
              applyPaintOpToTarget(ops, [fence.node.id], role, materialsMap, paintFinishArg)
            }
          },
        },
      }
    }

    if (effPart === 'base' && fence.node.baseStyle === 'floating') {
      return {
        ok: false,
        error: toolError(
          'target_not_found',
          `Fence "${fence.node.name}" uses base: "floating" and has no base kickboard.`,
          'Use part: "all", "frame", or "infill".',
        ),
      }
    }
    if (effPart === 'infill' && fence.node.showInfill === false) {
      return {
        ok: false,
        error: toolError(
          'target_not_found',
          `Fence "${fence.node.name}" has no infill to paint.`,
          'Use part: "all", "frame", or "base".',
        ),
      }
    }

    const roles: string[] | undefined =
      effPart === 'all'
        ? undefined
        : effPart === 'frame'
          ? ['posts', 'rail']
          : effPart === 'infill'
            ? ['infill']
            : ['base']

    return {
      ok: true,
      plan: {
        displayName: fence.node.name ?? trimmed,
        detailLabel: effPart,
        apply: (ops, _ref, materialsMap, paintFinishArg) => {
          if (!roles) {
            applyPaintOpToTarget(ops, [fence.node.id], undefined, materialsMap, paintFinishArg)
          } else {
            for (const role of roles) {
              applyPaintOpToTarget(ops, [fence.node.id], role, materialsMap, paintFinishArg)
            }
          }
        },
      },
    }
  }

  // 6. Stair
  const stair = stairs.find((s) => typeof s.name === 'string' && normalizeName(s.name) === key)
  if (stair) {
    if (surface !== undefined || part !== undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_parameter',
          `"surface" and "part" are not supported for stair "${stair.name}".`,
          'Omit surface and part when painting a stair.',
        ),
      }
    }
    const slots = nodeSlotDeclarations(stair)?.map((s) => s.slotId) ?? ['treads', 'body']
    return {
      ok: true,
      plan: {
        displayName: stair.name ?? trimmed,
        detailLabel: 'stair',
        apply: (ops, _ref, materialsMap, paintFinishArg) => {
          for (const slotId of slots) {
            applyPaintOpToTarget(ops, [stair.id], slotId, materialsMap, paintFinishArg)
          }
        },
      },
    }
  }

  const allCandidates = collectPaintableTargetNames(operations)
  const closest = findClosestNames(trimmed, allCandidates)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : allCandidates.length > 0
        ? `Available targets: ${allCandidates
            .slice(0, 8)
            .map((n) => `"${n}"`)
            .join(', ')}.`
        : 'Create rooms, walls, openings, roofs, fences, or stairs first.'
  return {
    ok: false,
    error: toolError('unknown_name', `No target has the name "${rawTarget}".`, fix),
  }
}

export async function handleSetMaterial(
  operations: SceneOperations,
  input: SetMaterialInput,
): Promise<ToolResult> {
  if (!operations.getActiveScene()) {
    return noActiveProjectError()
  }

  if (!Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 200) {
    return toolError(
      'invalid_parameter',
      'targets must be an array of 1 to 200 target names.',
      'Pass targets as a non-empty array of specific names (rooms, "<room> / <side> wall", openings, roofs, fences, or stairs).',
    )
  }

  for (const t of input.targets) {
    if (typeof t !== 'string' || t.trim().length === 0) {
      return toolError(
        'invalid_parameter',
        'Every entry in targets must be a non-empty target name string.',
        'Remove empty strings from targets.',
      )
    }
  }

  if (
    input.surface !== undefined &&
    (typeof input.surface !== 'string' ||
      !SET_MATERIAL_SURFACES.includes(input.surface as SetMaterialSurface))
  ) {
    return toolError(
      'invalid_parameter',
      `Invalid surface "${String(input.surface)}".`,
      `Use one of: ${SET_MATERIAL_SURFACES.join(', ')}.`,
    )
  }

  if (
    input.part !== undefined &&
    (typeof input.part !== 'string' || !SET_MATERIAL_PARTS.includes(input.part as SetMaterialPart))
  ) {
    return toolError(
      'invalid_parameter',
      `Invalid part "${String(input.part)}".`,
      `Use one of: ${SET_MATERIAL_PARTS.join(', ')}.`,
    )
  }

  const hasMaterial = input.material !== undefined
  const hasColor = input.color !== undefined
  const hasReset = input.reset === true
  const choiceCount = [hasMaterial, hasColor, hasReset].filter(Boolean).length
  if (choiceCount !== 1 || input.reset === false) {
    return toolError(
      'invalid_parameter',
      'Provide exactly one of: material, color, or reset: true.',
      'Pass material: "<id>", color: "#rrggbb", or reset: true.',
    )
  }

  if (hasColor) {
    if (typeof input.color !== 'string' || !HEX_COLOR_RE.test(input.color.trim())) {
      return toolError(
        'invalid_color',
        `Invalid color "${String(input.color)}".`,
        'Pass a 6-digit hex color such as "#ECEFF1" or "#37474F".',
      )
    }
  }

  const currentMaterials: Record<SceneMaterialId, SceneMaterial> = {
    ...(operations.getMaterials?.() ?? operations.exportSceneGraph().materials ?? {}),
  }

  let normalizedMatRef: string | undefined
  if (hasMaterial) {
    if (typeof input.material !== 'string' || input.material.trim().length === 0) {
      return toolError(
        'invalid_parameter',
        'material must be a non-empty material ID string.',
        'Call search_materials to find a valid material ID.',
      )
    }
    const candidateRef = normalizeLibraryMaterialRef(input.material)
    try {
      normalizedMatRef = requireMaterialRef(candidateRef, undefined, undefined, {
        paint: true,
        materials: currentMaterials,
      })
    } catch (error) {
      if (isAgentRefusal(error)) {
        const nearest = nearestLibraryMaterials(input.material, undefined, 4).map((entry) =>
          stripLibraryPrefix(entry),
        )
        return toolError(
          'unknown_material',
          sanitizePascalIds(error.message),
          `Call search_materials to find a valid material ID, or try: ${nearest.join(', ')}.`,
        )
      }
      throw error
    }
  }

  // Resolve ALL targets atomically before making any change
  const rooms = getAllProjectRooms(operations)
  const openings = getAllOpenings(operations)
  const roofs = getAllRoofs(operations)
  const fences = getAllFences(operations)
  const stairs = getAllStairs(operations)

  const plans: ResolvedTargetPlan[] = []
  for (const rawTarget of input.targets) {
    const res = resolveSingleTarget({
      rawTarget,
      surface: input.surface as SetMaterialSurface | undefined,
      part: input.part as SetMaterialPart | undefined,
      operations,
      rooms,
      openings,
      roofs,
      fences,
      stairs,
    })
    if (!res.ok) return res.error
    plans.push(res.plan)
  }

  // Compute finish reference + SceneMaterial (if exact color)
  let resolvedRef: string | undefined
  let createdColorMaterial: SceneMaterial | undefined
  let paintFinishArg: { material?: string; color?: string; exact?: boolean; erase?: true }

  if (hasReset) {
    resolvedRef = undefined
    paintFinishArg = { erase: true }
  } else if (hasColor) {
    const trimmedHex = input.color!.trim()
    const colorResult = exactColorMaterial(currentMaterials, trimmedHex)
    resolvedRef = colorResult.ref
    if (colorResult.created) {
      createdColorMaterial = colorResult.sceneMaterial
      currentMaterials[colorResult.sceneMaterial.id as SceneMaterialId] = colorResult.sceneMaterial
    }
    paintFinishArg = { color: trimmedHex, exact: true }
  } else {
    resolvedRef = normalizedMatRef
    paintFinishArg = { material: normalizedMatRef! }
  }

  const beforeWarnings = checkDesignGeometry(operations)
  const previousGraph = operations.exportSceneGraph()

  try {
    runScopedHistoryStep(operations, () => {
      if (createdColorMaterial) {
        operations.applyPatch([{ op: 'upsert_material', material: createdColorMaterial }])
      }
      for (const plan of plans) {
        plan.apply(operations, resolvedRef, currentMaterials, paintFinishArg)
      }
    })
  } catch (error) {
    operations.loadJSON(previousGraph)
    if (isAgentRefusal(error)) {
      return toolError(
        'invalid_parameter',
        sanitizePascalIds(error.message),
        'Check target names and surface/part parameters and try again.',
      )
    }
    throw error
  }

  const saveErr = await saveDraftOrRollback(operations, 'set_material', previousGraph)
  if (saveErr) return saveErr

  const afterWarnings = checkDesignGeometry(operations)
  const newWarningsCount = countNewWarnings(beforeWarnings, afterWarnings)

  const uniqueDetails = [...new Set(plans.map((p) => p.detailLabel))]
  const detailSuffix = uniqueDetails.length === 1 ? ` (${uniqueDetails[0]})` : ''
  const targetNamesStr = plans.map((p) => `"${p.displayName}"`).join(', ')
  const countLabel = `${plans.length} ${plans.length === 1 ? 'target' : 'targets'}`

  const actionLine = hasReset
    ? `Reset material to default on ${countLabel}${detailSuffix}: ${targetNamesStr}.`
    : hasColor
      ? `Applied color ${input.color!.trim().toUpperCase()} to ${countLabel}${detailSuffix}: ${targetNamesStr}.`
      : `Applied material "${stripLibraryPrefix(normalizedMatRef!)}" to ${countLabel}${detailSuffix}: ${targetNamesStr}.`

  return toolSuccess([actionLine, formatWarningsLine(newWarningsCount)].join('\n'))
}

export function registerMaterialTools(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'search_materials',
    {
      title: 'Search materials',
      description:
        'Search Pascal PBR material library by keyword, category, or surface to find exact material IDs before calling set_material.',
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe('Keyword query (e.g. "white stucco", "oak wood", "roof tile", "concrete").'),
        category: z
          .enum(MATERIAL_CATEGORIES)
          .optional()
          .describe('Optional material category filter.'),
        surface: z
          .enum(MATERIAL_SURFACES)
          .optional()
          .describe(
            'Optional surface compatibility filter (wall, floor, ceiling, roof, outdoor, furniture).',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum number of results to return (1..50). Defaults to 20.'),
      }),
    },
    async (args) => handleSearchMaterials(operations, args),
  )

  server.registerTool(
    'set_material',
    {
      title: 'Set material or color',
      description:
        'Apply a library material, exact hex color (#rrggbb), or reset to default on 1-200 named targets (rooms, "<room> / <side> wall", openings, roofs, fences, or stairs).',
      inputSchema: z.object({
        targets: z
          .array(z.string())
          .min(1)
          .max(200)
          .describe('List of 1-200 specific target names.'),
        surface: z
          .enum(SET_MATERIAL_SURFACES)
          .optional()
          .describe(
            'Surface for rooms ("floor", "ceiling", "walls", "exterior") or walls ("exterior", "interior", "both").',
          ),
        part: z
          .enum(SET_MATERIAL_PARTS)
          .optional()
          .describe(
            'Part for openings ("all", "frame", "panel"), roofs ("top", "edge", "wall", "fascia"), or fences/railings ("all", "frame", "infill", "base").',
          ),
        material: z
          .string()
          .optional()
          .describe('Material ID from search_materials (with or without library: prefix).'),
        color: z.string().optional().describe('Exact hex color in "#rrggbb" format.'),
        reset: z
          .boolean()
          .optional()
          .describe('Set true to clear custom material/color and restore default.'),
      }),
    },
    async (args) => handleSetMaterial(operations, args),
  )
}
