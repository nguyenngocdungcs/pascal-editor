import { containsPoint } from '@pascal-app/core'
import {
  type AgentHostRuntime,
  applyAgentOutcome,
  type CatalogAsset,
  placeItems,
  wallResolvedHeight,
  writeCollections,
} from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type {
  AnyNode,
  AnyNodeId,
  DoorNode,
  ItemNode,
  LevelNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import { type ToolErrorResult, toolError } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { formatNumber, ROOM_MAX_NAME_LENGTH } from '../../helpers/units'
import { getAllNamedEntities } from '../cross-floor/placement'
import { getFloorLabel } from '../floors/helpers'
import { isPlainObject, type LotBounds, polygonBounds } from '../rooms/bss'
import {
  ITEM_REF_KEYS,
  type ItemBssObject,
  inferWallItemRoomAndSide,
  type PlaceItemEntry,
  parseItemAgainstString,
  resolveItemPlacement,
  resolveItemPlanAabbInLevel,
  validateAndNormalizeItemBss,
  yawToFacing,
} from './bss'
import { findCatalogAsset, ITEM_CATALOG_ITEMS } from './catalog'

type Patch = Parameters<SceneOperations['applyPatch']>[0][number]

const PASCAL_ID_RE =
  /\b(?:level|site|bldg|zone|wall|door|win|slab|ceil|item|stair|fop|sep)_[A-Za-z0-9_-]+\b/gi

function sanitizePascalIds(text: string): string {
  return text.replace(PASCAL_ID_RE, 'target')
}

export function getAllItems(operations: SceneOperations): ItemNode[] {
  return operations.findNodes({ type: 'item' }) as ItemNode[]
}

export function findItemByName(items: readonly ItemNode[], rawName: string): ItemNode | undefined {
  const key = normalizeName(rawName)
  return items.find((i) => typeof i.name === 'string' && normalizeName(i.name) === key)
}

export function unknownItemError(items: readonly ItemNode[], query: string): ToolErrorResult {
  const names = items
    .map((i) => i.name)
    .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
  const closest = findClosestNames(query, names)
  const fix =
    closest.length > 0
      ? `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}.`
      : names.length > 0
        ? `Available items: ${names.map((n) => `"${n}"`).join(', ')}.`
        : 'No items exist yet. Call create_item first.'
  return toolError('unknown_name', `No item has the name "${query}".`, fix)
}

export function validateItemName(
  rawName: string,
): { ok: true; name: string } | { ok: false; error: ToolErrorResult } {
  const trimmed = rawName.trim()
  if (trimmed.length < 1 || trimmed.length > ROOM_MAX_NAME_LENGTH) {
    return {
      ok: false,
      error: toolError(
        'invalid_name',
        `Item name must be between 1 and ${ROOM_MAX_NAME_LENGTH} characters.`,
        `Provide a non-empty name with at most ${ROOM_MAX_NAME_LENGTH} characters.`,
      ),
    }
  }
  return { ok: true, name: trimmed }
}

function collectUsedProjectNames(operations: SceneOperations, excludeItemId?: string): Set<string> {
  const used = new Set<string>()
  for (const entity of getAllNamedEntities(operations)) {
    used.add(normalizeName(entity.name))
  }
  for (const item of getAllItems(operations)) {
    if (item.id !== excludeItemId && typeof item.name === 'string') {
      used.add(normalizeName(item.name))
    }
  }
  return used
}

export function findProjectDuplicateName(
  operations: SceneOperations,
  candidateName: string,
  excludeItemId?: string,
): { kind: string; name: string } | null {
  const key = normalizeName(candidateName)
  for (const entity of getAllNamedEntities(operations)) {
    if (normalizeName(entity.name) === key) {
      return {
        kind: entity.kind === 'light_well' ? 'light well' : entity.kind,
        name: entity.name,
      }
    }
  }
  for (const item of getAllItems(operations)) {
    if (
      item.id !== excludeItemId &&
      typeof item.name === 'string' &&
      normalizeName(item.name) === key
    ) {
      return { kind: 'item', name: item.name }
    }
  }
  return null
}

export function suggestUniqueItemName(
  operations: SceneOperations,
  rawName: string,
  excludeItemId?: string,
): string {
  const used = collectUsedProjectNames(operations, excludeItemId)
  const baseMatch = /^(.*?)\s+(\d+)$/.exec(rawName.trim())
  const base = baseMatch ? baseMatch[1]! : rawName.trim()
  let n = baseMatch ? Number(baseMatch[2]) + 1 : 2
  while (used.has(normalizeName(`${base} ${n}`))) {
    n++
  }
  return `${base} ${n}`
}

export function generateDefaultItemName(operations: SceneOperations, assetName: string): string {
  const used = collectUsedProjectNames(operations)
  let n = 1
  while (used.has(normalizeName(`${assetName} ${n}`))) {
    n++
  }
  return `${assetName} ${n}`
}

export function resolveItemFloorId(
  item: ItemNode,
  nodes: Readonly<Record<string, AnyNode>>,
): string | null {
  let current: AnyNode | undefined = item
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.type === 'level') return current.id
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return null
}

export function itemMatchesRoom(params: {
  item: ItemNode
  bss: ItemBssObject
  room: ZoneNode
  nodes: Readonly<Record<string, AnyNode>>
}): boolean {
  const { item, bss, room, nodes } = params
  if (resolveItemFloorId(item, nodes) !== room.parentId) return false
  const roomKey = normalizeName(room.name)
  if (bss.in && normalizeName(bss.in) === roomKey) return true
  if (bss.against) {
    const parsed = parseItemAgainstString(bss.against)
    if (parsed.ok && normalizeName(parsed.room) === roomKey) return true
  }

  const parent = item.parentId ? nodes[item.parentId] : undefined
  if (parent?.type === 'wall') {
    const inferred = inferWallItemRoomAndSide(item, parent as WallNode, [room])
    if (inferred) return true
  }

  if (parent?.type === 'ceiling' && parent.zoneId === room.id) {
    return true
  }

  const aabb = resolveItemPlanAabbInLevel(item, nodes)
  if (aabb && room.polygon.length >= 3) {
    const cx = (aabb.minX + aabb.maxX) / 2
    const cz = (aabb.minZ + aabb.maxZ) / 2
    if (
      containsPoint(
        [
          {
            outer: room.polygon as [number, number][],
            holes: (room.holes as [number, number][][]) ?? [],
          },
        ],
        [cx, cz],
      )
    ) {
      return true
    }
  }
  return false
}

function translatePlaceItemRefusal(params: {
  code: string
  errorText: string
  entry: PlaceItemEntry
  itemName: string
  targetFloor: LevelNode
  nodes: Readonly<Record<string, AnyNode>>
}): ToolErrorResult {
  const { code, errorText, entry, itemName, targetFloor, nodes } = params
  const asset = findCatalogAsset(entry.assetId)
  const dims = (asset?.dimensions ?? [1, 1, 1]) as [number, number, number]

  if (code === 'blocks_door') {
    const doorMatch = /\bdoor\s+(door_[A-Za-z0-9_-]+)/i.exec(errorText)
    const doorId = doorMatch?.[1]
    const doorNode = doorId ? (nodes[doorId] as DoorNode | undefined) : undefined
    const doorName = doorNode?.name ?? 'a door'

    const candMatch =
      /A spot that fits:\s*\((-?[\d.]+),\s*(-?[\d.]+)\),\s*turned\s*(-?[\d.]+)°/i.exec(errorText)
    let candHint = ''
    if (candMatch) {
      const cx = Number(candMatch[1])
      const cz = Number(candMatch[2])
      const deg = Number(candMatch[3])
      const facing = yawToFacing((deg * Math.PI) / 180)
      candHint = ` Try another wall or position such as at: { x: ${formatNumber(cx)}, z: ${formatNumber(cz)} }, facing: "${facing}".`
    }

    return toolError(
      'blocks_door',
      `Item "${itemName}" (${entry.assetId}) blocks the clearance zone of "${doorName}".`,
      `Move "${itemName}" to another wall or spot in the room clear of "${doorName}".${candHint}`,
    )
  }

  if (code === 'too_large_for_room') {
    const floorRooms = Object.values(nodes).filter(
      (n): n is ZoneNode =>
        n.type === 'zone' &&
        n.parentId === targetFloor.id &&
        (n.spaceRole === 'room' || n.spaceRole === undefined) &&
        n.polygon.length >= 3,
    )
    const room = floorRooms.find((r) =>
      containsPoint(
        [
          {
            outer: r.polygon as [number, number][],
            holes: (r.holes as [number, number][][]) ?? [],
          },
        ],
        [entry.x, entry.z],
      ),
    )
    if (room) {
      const rb = polygonBounds(room.polygon)
      const rw = Number((rb.maxX - rb.minX).toFixed(2))
      const rd = Number((rb.maxZ - rb.minZ).toFixed(2))
      return toolError(
        'too_large_for_room',
        `Item "${itemName}" (${dims[0].toFixed(2)} x ${dims[2].toFixed(2)} m) is too large for "${room.name}" (${formatNumber(rw)} x ${formatNumber(rd)} m) in any orientation.`,
        'Choose a smaller item with search_items, or enlarge the room with update_room.',
      )
    }
    return toolError(
      'too_large_for_room',
      `Item "${itemName}" (${dims[0].toFixed(2)} x ${dims[2].toFixed(2)} m) is too large for the target room in any orientation.`,
      'Choose a smaller item with search_items, or enlarge the room with update_room.',
    )
  }

  if (code === 'outside_rooms') {
    return toolError(
      'outside_rooms',
      `Indoor item "${itemName}" (${entry.assetId}) cannot be placed outside every room on ${getFloorLabel(targetFloor)}.`,
      'Place indoor items inside a room using "in" or "against" (only outdoor items may stand outside rooms).',
    )
  }

  if (code === 'item_too_tall') {
    return toolError(
      'item_too_tall',
      `Item "${itemName}" (${dims[1].toFixed(2)} m tall) exceeds the wall height on ${getFloorLabel(targetFloor)}.`,
      'Choose a shorter item with search_items, or increase the floor height with update_floor.',
    )
  }

  if (code === 'roof_level') {
    return toolError(
      'invalid_placement',
      `Cannot place "${itemName}" on ${getFloorLabel(targetFloor)}.`,
      'Choose a standard occupied floor (0, 1, ...) for this item.',
    )
  }

  return toolError(
    'invalid_placement',
    sanitizePascalIds(errorText),
    'Adjust the item placement or parameters and try again.',
  )
}

/**
 * Execute `@pascal-app/core/agent-operations`'s `placeItems` with `ITEM_CATALOG`,
 * applying changes through `SceneOperations` when accepted or returning a clean
 * 3-part error without Pascal IDs when refused.
 * Must be called inside `runScopedHistoryStep`.
 */
export function placeItemViaCore(params: {
  operations: SceneOperations
  targetFloor: LevelNode
  entry: PlaceItemEntry
  itemName: string
}): { ok: true; itemId: AnyNodeId } | { ok: false; error: ToolErrorResult } {
  const { operations, targetFloor, entry, itemName } = params
  const nodesBefore = operations.getNodes()

  // placeItems's onWall falls back to 2.5 m when wall.height is undefined; supply resolved height
  // on a temporary read-only view so wall items on taller floors (e.g. 3.6 m) keep their elevation.
  let nodesForPlace = nodesBefore
  if (entry.targetNodeId) {
    const targetWall = nodesBefore[entry.targetNodeId as AnyNodeId]
    if (targetWall?.type === 'wall' && targetWall.height === undefined) {
      const resolvedH = wallResolvedHeight(nodesBefore, targetWall)
      nodesForPlace = {
        ...nodesBefore,
        [targetWall.id]: { ...targetWall, height: resolvedH },
      }
    }
  }

  let outcome: ReturnType<typeof placeItems>
  try {
    outcome = placeItems(
      nodesForPlace,
      { levelId: targetFloor.id, items: [entry] },
      { activeLevelId: targetFloor.id, catalog: ITEM_CATALOG_ITEMS },
    )
  } catch (error) {
    if (isAgentRefusal(error)) {
      return {
        ok: false,
        error: translatePlaceItemRefusal({
          code: error.code,
          errorText: error.message,
          entry,
          itemName,
          targetFloor,
          nodes: nodesBefore,
        }),
      }
    }
    throw error
  }

  const items = (
    outcome.result as {
      items?: Array<{ ok: boolean; itemId?: string; code?: string; error?: string }>
    }
  ).items
  const placed = items?.[0]
  if (!placed?.ok || !placed.itemId) {
    return {
      ok: false,
      error: translatePlaceItemRefusal({
        code: placed?.code ?? 'invalid_placement',
        errorText: placed?.error ?? 'Could not place item at the specified position.',
        entry,
        itemName,
        targetFloor,
        nodes: nodesBefore,
      }),
    }
  }

  const runtime: AgentHostRuntime = {
    getNodes: () => operations.getNodes(),
    applyChanges: (changes) => {
      const patches: Patch[] = [
        ...(changes.materials ?? []).map((material) => ({
          op: 'upsert_material' as const,
          material,
        })),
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
      if (patches.length > 0) {
        operations.applyPatch(patches)
      }
      if (changes.collections && Object.keys(changes.collections).length > 0) {
        operations.setCollections(
          writeCollections(operations.getCollections(), changes.collections),
        )
      }
    },
    reconcile: () => {
      operations.deriveStructure()
    },
  }

  applyAgentOutcome(outcome, runtime)
  return { ok: true, itemId: placed.itemId as AnyNodeId }
}

/**
 * Sync `ItemNode.metadata.bss` reference fields (`in`, `against`, `on`, `north_of`, `south_of`,
 * `east_of`, `west_of`) across all items when a room, stair, light well, or item is renamed.
 */
export function syncRenamedEntityInItemBss(
  operations: SceneOperations,
  oldName: string,
  newName: string,
): number {
  const oldKey = normalizeName(oldName)
  if (oldKey === normalizeName(newName)) return 0

  let updatedCount = 0
  const items = getAllItems(operations)
  for (const item of items) {
    const rawBss = item.metadata?.bss
    if (!isPlainObject(rawBss)) continue
    let changed = false
    const nextBss: Record<string, unknown> = { ...rawBss }

    for (const key of ITEM_REF_KEYS) {
      const val = nextBss[key]
      if (typeof val === 'string' && normalizeName(val) === oldKey) {
        nextBss[key] = newName
        changed = true
      }
    }

    if (typeof nextBss.against === 'string') {
      const parsed = parseItemAgainstString(nextBss.against)
      if (parsed.ok && normalizeName(parsed.room) === oldKey) {
        nextBss.against = `${newName} / ${parsed.side} wall`
        changed = true
      }
    }

    if (changed) {
      operations.updateNode(item.id, {
        metadata: { ...item.metadata, bss: nextBss },
      })
      updatedCount++
    }
  }
  return updatedCount
}

export type ItemRelocateSnapshot = {
  id: AnyNodeId
  name: string
  asset: CatalogAsset
  floorId: string
  bss: ItemBssObject | Record<string, unknown>
}

/**
 * Re-resolve and relocate (or recreate) an `ItemNode` from its stored `metadata.bss`.
 * Must be called inside a transaction with `previousGraph` rollback in the caller.
 */
export function relocateItemFromBss(params: {
  operations: SceneOperations
  snapshot: ItemRelocateSnapshot
  orderedFloors: readonly LevelNode[]
  lotBounds: LotBounds
}): { ok: true; itemId?: AnyNodeId; skipped?: boolean } | { ok: false; error: ToolErrorResult } {
  const { operations, snapshot, orderedFloors, lotBounds } = params
  const targetFloor = orderedFloors.find((f) => f.id === snapshot.floorId)
  if (!targetFloor) {
    return { ok: true, skipped: true }
  }

  const asset: CatalogAsset = findCatalogAsset(snapshot.asset.id) ?? { ...snapshot.asset }
  const validated = validateAndNormalizeItemBss(snapshot.bss, asset)
  if (!validated.ok) {
    return { ok: true, skipped: true }
  }
  if (validated.value.anchorKind === 'at') {
    return { ok: true, skipped: true }
  }

  const existing = operations.getNode(snapshot.id)
  if (existing) {
    operations.deleteNode(snapshot.id, true)
  }

  const resolved = resolveItemPlacement({
    validated: validated.value,
    asset,
    targetFloor,
    orderedFloors,
    nodes: operations.getNodes(),
    lotBounds,
  })
  if (!resolved.ok) return resolved

  const placed = placeItemViaCore({
    operations,
    targetFloor,
    entry: resolved.value.entry,
    itemName: snapshot.name,
  })
  if (!placed.ok) return placed

  const newNode = operations.getNode(placed.itemId) as ItemNode | null
  operations.updateNode(placed.itemId, {
    name: snapshot.name,
    metadata: { ...(newNode?.metadata ?? {}), bss: resolved.value.bss },
  })
  return { ok: true, itemId: placed.itemId }
}
