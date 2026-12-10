import { doorPositionForFacing } from '@pascal-app/core'
import { addWallOpening } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  clampDoorToWall,
  clampWindowToWall,
  doorFacing,
  doorHardwareSides,
  doorTypeFields,
  SILLLESS_WINDOW_TYPES,
  type WallOpeningInput,
  wallOpeningCeilingOver,
  windowTypeFields,
} from '@pascal-app/core/building'
import type {
  AnyNodeId,
  DoorNode,
  SeparatorNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { DEFAULT_WINDOW_SILL_M, formatNumber } from '../../helpers/units'
import { isPlainObject } from '../rooms/bss'
import {
  applyAgentOp,
  findRoomByName,
  getAllProjectRooms,
  unknownRoomError,
} from '../rooms/helpers'
import {
  computeOpeningTargetCoord,
  type DoorType,
  type OpeningAlign,
  type OpeningBssObject,
  type OpeningKind,
  type OpeningSide,
  parseOpeningOnString,
  roomEdgeSpan,
  validateAndNormalizeOpeningBss,
  type WindowType,
} from './bss'

export type OpeningNode = DoorNode | WindowNode

const AXIS_EPS = 1e-3
const LINE_MATCH_EPS = 1e-2

export function getAllOpenings(operations: SceneOperations): OpeningNode[] {
  const doors = operations.findNodes({ type: 'door' }) as DoorNode[]
  const windows = operations.findNodes({ type: 'window' }) as WindowNode[]
  return [...doors, ...windows]
}

export function findOpeningByName(
  openings: readonly OpeningNode[],
  rawName: string,
): OpeningNode | undefined {
  const key = normalizeName(rawName)
  return openings.find((o) => typeof o.name === 'string' && normalizeName(o.name) === key)
}

export function unknownOpeningError(
  openings: readonly OpeningNode[],
  query: string,
): ToolErrorResult {
  const names = openings
    .map((o) => o.name)
    .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available openings: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No openings exist yet. Call create_opening first.'
  return toolError('unknown_name', `No opening has the name "${query}".`, fix)
}

/**
 * Generate the smallest unused positive-integer opening name `<room> / <side> <kind> <n>`.
 */
export function generateOpeningName(
  openings: readonly OpeningNode[],
  roomName: string,
  side: OpeningSide,
  kind: OpeningKind,
  excludeOpeningId?: string,
): string {
  const used = new Set(
    openings
      .filter((o) => o.id !== excludeOpeningId && typeof o.name === 'string')
      .map((o) => normalizeName(o.name!)),
  )
  let n = 1
  while (used.has(normalizeName(`${roomName} / ${side} ${kind} ${n}`))) {
    n++
  }
  return `${roomName} / ${side} ${kind} ${n}`
}

type CollinearSegment = {
  wall: WallNode
  min: number
  max: number
  length: number
}

function classifyCollinearBoundary(
  start: readonly [number, number],
  end: readonly [number, number],
  axis: 'H' | 'V',
  coord: number,
  edgeMin: number,
  edgeMax: number,
): { min: number; max: number; length: number } | null {
  const isSameAxis =
    axis === 'H'
      ? Math.abs(start[1] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[1] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[0] - start[0]) > AXIS_EPS
      : Math.abs(start[0] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[0] - coord) <= LINE_MATCH_EPS &&
        Math.abs(end[1] - start[1]) > AXIS_EPS
  if (!isSameAxis) return null
  const a = axis === 'H' ? start[0] : start[1]
  const b = axis === 'H' ? end[0] : end[1]
  const min = Math.min(a, b)
  const max = Math.max(a, b)
  if (max <= edgeMin + AXIS_EPS || min >= edgeMax - AXIS_EPS) return null
  return { min, max, length: Math.hypot(end[0] - start[0], end[1] - start[1]) }
}

export type ResolvedTargetWall = {
  room: ZoneNode
  wall: WallNode
  wallLength: number
  t: number
}

/**
 * Resolve `"<room> / <side>"` and alignment/offset to a physical `WallNode` and wall-local `t` (`0..1`).
 */
export function resolveOpeningTargetWall(
  operations: SceneOperations,
  roomNameQuery: string,
  side: OpeningSide,
  width: number,
  align: OpeningAlign,
  offset: number | undefined,
  kind: OpeningKind,
): { ok: true; value: ResolvedTargetWall } | { ok: false; error: ToolErrorResult } {
  const allRooms = getAllProjectRooms(operations)
  const room = findRoomByName(allRooms, roomNameQuery)
  if (!room) {
    return { ok: false, error: unknownRoomError(allRooms, roomNameQuery) }
  }

  const edge = roomEdgeSpan(room, side, align)
  const targetCoord = computeOpeningTargetCoord(edge.min, edge.max, width, align, offset)
  const levelWalls = operations.findNodes({
    type: 'wall',
    parentId: room.parentId as AnyNodeId | null,
  }) as WallNode[]

  const collinearWalls: CollinearSegment[] = []
  for (const wall of levelWalls) {
    if (Math.abs(wall.curveOffset ?? 0) > AXIS_EPS) continue
    const seg = classifyCollinearBoundary(
      wall.start,
      wall.end,
      edge.axis,
      edge.coord,
      edge.min,
      edge.max,
    )
    if (seg) {
      collinearWalls.push({ wall, min: seg.min, max: seg.max, length: seg.length })
    }
  }

  if (collinearWalls.length === 0) {
    return {
      ok: false,
      error: toolError(
        'wall_not_found',
        `No physical wall exists on "${room.name} / ${side}".`,
        'Check the floor plan with view_plan and choose a wall side that is not in open_sides or missing walls.',
      ),
    }
  }

  const containing = collinearWalls.filter(
    (s) => targetCoord >= s.min - AXIS_EPS && targetCoord <= s.max + AXIS_EPS,
  )

  const segmentOverlapLength = (s: CollinearSegment): number =>
    Math.min(s.max, edge.max) - Math.max(s.min, edge.min)

  let chosen: CollinearSegment | undefined
  if (containing.length > 0) {
    // Prefer a segment long enough to host the opening if multiple touch at targetCoord
    chosen =
      containing.find((s) => segmentOverlapLength(s) >= width - 1e-4) ??
      containing.sort((a, b) => segmentOverlapLength(b) - segmentOverlapLength(a))[0]
  } else {
    // Check whether targetCoord falls on an open_sides SeparatorNode
    const levelSeps = operations.findNodes({
      type: 'separator',
      parentId: room.parentId as AnyNodeId | null,
    }) as SeparatorNode[]
    const onSeparator = levelSeps.some((sep) => {
      const sepSeg = classifyCollinearBoundary(
        sep.start,
        sep.end,
        edge.axis,
        edge.coord,
        edge.min,
        edge.max,
      )
      return (
        sepSeg !== null &&
        targetCoord >= sepSeg.min - AXIS_EPS &&
        targetCoord <= sepSeg.max + AXIS_EPS
      )
    })
    if (onSeparator) {
      return {
        ok: false,
        error: toolError(
          'wall_not_found',
          `No physical wall exists at that position on "${room.name} / ${side}" because it is an open side.`,
          'Place the opening on the walled section of the edge or remove the open_sides setting.',
        ),
      }
    }
    // Otherwise pick the nearest collinear wall segment along this edge
    chosen = [...collinearWalls].sort((a, b) => {
      const distA = targetCoord < a.min ? a.min - targetCoord : targetCoord - a.max
      const distB = targetCoord < b.min ? b.min - targetCoord : targetCoord - b.max
      return distA - distB
    })[0]
  }

  if (!chosen) {
    return {
      ok: false,
      error: toolError(
        'wall_not_found',
        `No physical wall exists on "${room.name} / ${side}".`,
        'Check the floor plan with view_plan and choose a walled room edge.',
      ),
    }
  }

  const effectiveLength = segmentOverlapLength(chosen)
  if (effectiveLength < width - 1e-4) {
    return {
      ok: false,
      error: toolError(
        'wall_too_short',
        `${room.name} / ${side} wall is ${formatNumber(Number(effectiveLength.toFixed(2)))} m long, too short for a ${formatNumber(width)} m ${kind}.`,
        `Reduce width to at most ${formatNumber(Number(effectiveLength.toFixed(2)))} m.`,
      ),
    }
  }

  const startAlong = edge.axis === 'H' ? chosen.wall.start[0] : chosen.wall.start[1]
  const endAlong = edge.axis === 'H' ? chosen.wall.end[0] : chosen.wall.end[1]
  const denom = endAlong - startAlong
  const t = Math.abs(denom) > 1e-6 ? (targetCoord - startAlong) / denom : 0.5

  return {
    ok: true,
    value: {
      room,
      wall: chosen.wall,
      wallLength: chosen.length,
      t,
    },
  }
}

export function buildAddWallOpeningInput(params: {
  kind: OpeningKind
  name: string
  wallId: string
  t: number
  bss: OpeningBssObject
}): WallOpeningInput {
  const { kind, name, wallId, t, bss } = params
  if (kind === 'door') {
    return {
      kind: 'door',
      name,
      wallId,
      t,
      width: bss.width,
      height: bss.height,
      doorType: bss.type as DoorType,
      openingKind: bss.opening_kind ?? 'door',
      swingDirection: bss.swing ?? 'inward',
      hingesSide: bss.hinge ?? 'left',
      force: true,
    }
  }
  return {
    kind: 'window',
    name,
    wallId,
    t,
    width: bss.width,
    height: bss.height,
    sillHeight: bss.sill ?? DEFAULT_WINDOW_SILL_M,
    windowType: bss.type as WindowType,
    force: true,
  }
}

export function computeInPlaceOpeningUpdatePatch(params: {
  operations: SceneOperations
  opening: OpeningNode
  wall: WallNode
  wallLength: number
  t: number
  nextName: string
  bss: OpeningBssObject
}):
  | { ok: true; patch: Partial<DoorNode> | Partial<WindowNode> }
  | { ok: false; error: ToolErrorResult } {
  const { operations, opening, wall, wallLength, t, nextName, bss } = params
  const nodes = operations.getNodes() as Record<
    AnyNodeId,
    ReturnType<SceneOperations['getNodes']>[AnyNodeId]
  >
  const rawX = t * wallLength

  if (opening.type === 'door') {
    const clamped = clampDoorToWall(wall, rawX, bss.width, bss.height, undefined, nodes)
    const wallCeiling = wallOpeningCeilingOver(
      wall,
      nodes,
      clamped.clampedX - bss.width / 2,
      clamped.clampedX + bss.width / 2,
    )
    if (!clamped.fits || bss.height > wallCeiling + 1e-6) {
      return {
        ok: false,
        error: toolError(
          'invalid_size',
          `Door height (${formatNumber(bss.height)} m) exceeds the wall height (${formatNumber(Number(wallCeiling.toFixed(2)))} m).`,
          `Reduce height to at most ${formatNumber(Number(wallCeiling.toFixed(2)))} m or raise the floor height with update_floor.`,
        ),
      }
    }

    const facing = doorFacing(wall)
    const basePos: [number, number, number] = [clamped.clampedX, clamped.clampedY, 0]
    const position = doorPositionForFacing(
      {
        position: basePos,
        rotation: [0, 0, 0],
        width: bss.width,
        height: bss.height,
        doorType: bss.type as DoorType,
        openingKind: bss.opening_kind ?? 'door',
      },
      facing.rotation,
    )
    const typeFields = doorTypeFields(bss.type as DoorType)
    const hardware = doorHardwareSides({ hingesSide: bss.hinge ?? 'left' })

    const patch: Partial<DoorNode> = {
      name: nextName,
      width: bss.width,
      height: bss.height,
      ...typeFields,
      doorCategory: typeFields.doorCategory ?? 'interior',
      trackStyle: typeFields.trackStyle ?? 'none',
      handle: typeFields.handle ?? true,
      openingShape: typeFields.openingShape ?? 'rectangle',
      openingKind: bss.opening_kind ?? 'door',
      swingDirection: bss.swing ?? 'inward',
      ...hardware,
      ...facing,
      position,
      metadata: { ...(opening.metadata ?? {}), bss },
    }
    return { ok: true, patch }
  }

  const rawY = (bss.sill ?? DEFAULT_WINDOW_SILL_M) + bss.height / 2
  const clamped = clampWindowToWall(wall, rawX, rawY, bss.width, bss.height, nodes)
  if (!clamped.fits) {
    return {
      ok: false,
      error: toolError(
        'invalid_size',
        `Window (${formatNumber(bss.width)} x ${formatNumber(bss.height)} m) does not fit under the wall top.`,
        'Reduce window height or width.',
      ),
    }
  }
  const winType = bss.type as WindowType
  const typeFields = windowTypeFields(winType)
  const patch: Partial<WindowNode> = {
    name: nextName,
    width: bss.width,
    height: bss.height,
    ...typeFields,
    sill: !SILLLESS_WINDOW_TYPES.has(winType),
    position: [clamped.clampedX, clamped.clampedY, 0],
    metadata: { ...(opening.metadata ?? {}), bss },
  }
  return { ok: true, patch }
}

/**
 * Update `metadata.bss.on` and `name` for all openings referencing `oldRoomName` when renamed to `newRoomName`.
 */
export function syncRenamedRoomInOpenings(
  operations: SceneOperations,
  oldRoomName: string,
  newRoomName: string,
): number {
  const oldKey = normalizeName(oldRoomName)
  if (oldKey === normalizeName(newRoomName)) return 0

  let updatedCount = 0
  const openings = getAllOpenings(operations)
  for (const opening of openings) {
    const currentName = opening.name ?? ''
    let nextName = currentName
    let changed = false

    const nameMatch = /^(.*?)\s*\/\s*(north|south|east|west)\s+(door|window)\s+(\d+)$/i.exec(
      currentName.trim(),
    )
    if (nameMatch && normalizeName(nameMatch[1]!) === oldKey) {
      const side = nameMatch[2]!.toLowerCase()
      const kind = nameMatch[3]!.toLowerCase()
      const num = nameMatch[4]!
      nextName = `${newRoomName} / ${side} ${kind} ${num}`
      changed = true
    }

    let nextMetadata = opening.metadata
    const rawBss = opening.metadata?.bss
    if (isPlainObject(rawBss) && typeof rawBss.on === 'string') {
      const parsedOn = parseOpeningOnString(rawBss.on)
      if (parsedOn.ok && normalizeName(parsedOn.room) === oldKey) {
        nextMetadata = {
          ...opening.metadata,
          bss: {
            ...rawBss,
            on: `${newRoomName} / ${parsedOn.side}`,
          },
        }
        changed = true
      }
    }

    if (changed) {
      operations.updateNode(opening.id, {
        ...(nextName !== currentName ? { name: nextName } : {}),
        ...(nextMetadata !== opening.metadata ? { metadata: nextMetadata } : {}),
      })
      updatedCount++
    }
  }
  return updatedCount
}

export type OpeningRelocateSnapshot = {
  id: AnyNodeId
  kind: OpeningKind
  name?: string
  bss: OpeningBssObject | Record<string, unknown>
}

/**
 * Re-resolve and relocate (or recreate if its old wall was replaced) an opening from its stored `bss`.
 * Must be called inside a transaction with `previousGraph` rollback in the caller.
 */
export function relocateOpeningFromBss(params: {
  operations: SceneOperations
  snapshot: OpeningRelocateSnapshot
}): { ok: true; openingId: AnyNodeId } | { ok: false; error: ToolErrorResult } {
  const { operations, snapshot } = params
  const validated = validateAndNormalizeOpeningBss(snapshot.bss, snapshot.kind)
  if (!validated.ok) return validated

  const { bss, roomName, side } = validated.value
  const resolvedWall = resolveOpeningTargetWall(
    operations,
    roomName,
    side,
    bss.width,
    bss.align,
    bss.offset,
    snapshot.kind,
  )
  if (!resolvedWall.ok) return resolvedWall

  const { room, wall, wallLength, t } = resolvedWall.value
  const normalizedBss: OpeningBssObject = {
    ...bss,
    on: `${room.name} / ${side}`,
  }

  const existing = operations.getNode(snapshot.id) as OpeningNode | undefined
  const allOpenings = getAllOpenings(operations)
  const prefix = normalizeName(`${room.name} / ${side} ${snapshot.kind} `)
  const oldName = existing?.name ?? snapshot.name ?? ''
  const sameEdgeName = oldName.length > 0 && normalizeName(oldName).startsWith(prefix)
  const nextName = sameEdgeName
    ? oldName
    : generateOpeningName(allOpenings, room.name, side, snapshot.kind, snapshot.id)

  const currentWallId = existing ? (existing.parentId ?? existing.wallId) : undefined
  if (existing && currentWallId === wall.id) {
    const computedPatch = computeInPlaceOpeningUpdatePatch({
      operations,
      opening: existing,
      wall,
      wallLength,
      t,
      nextName,
      bss: normalizedBss,
    })
    if (!computedPatch.ok) return computedPatch
    operations.updateNode(existing.id, computedPatch.patch)
    return { ok: true, openingId: existing.id }
  }

  if (existing) {
    operations.deleteNode(existing.id, true)
  }

  try {
    const res = applyAgentOp(
      operations,
      addWallOpening,
      buildAddWallOpeningInput({
        kind: snapshot.kind,
        name: nextName,
        wallId: wall.id,
        t,
        bss: normalizedBss,
      }),
      room.parentId,
    )
    const createdId = (snapshot.kind === 'door' ? res.doorId : res.windowId) as
      | AnyNodeId
      | undefined
    if (!createdId) {
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Could not place ${snapshot.kind} on ${room.name} / ${side} wall.`,
          'Adjust opening dimensions or placement and try again.',
        ),
      }
    }
    const created = operations.getNode(createdId) as OpeningNode | null
    operations.updateNode(createdId, {
      name: nextName,
      metadata: { ...(created?.metadata ?? {}), bss: normalizedBss },
    })
    return { ok: true, openingId: createdId }
  } catch (error) {
    if (isAgentRefusal(error)) {
      const wallLabel = `${room.name} / ${side} wall`
      if (error.code === 'wall_too_short') {
        return {
          ok: false,
          error: toolError(
            'wall_too_short',
            `${wallLabel} is too short for a ${formatNumber(normalizedBss.width)} m ${snapshot.kind}.`,
            'Reduce opening width to fit the wall.',
          ),
        }
      }
      if (error.code === 'wall_too_low') {
        return {
          ok: false,
          error: toolError(
            'invalid_size',
            `${snapshot.kind === 'door' ? 'Door' : 'Window'} height (${formatNumber(normalizedBss.height)} m) exceeds the height of ${wallLabel}.`,
            'Reduce opening height or raise the floor height with update_floor.',
          ),
        }
      }
      return {
        ok: false,
        error: toolError(
          'invalid_placement',
          `Could not place ${snapshot.kind} on ${wallLabel}.`,
          'Adjust opening dimensions or placement and try again.',
        ),
      }
    }
    throw error
  }
}
