// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { ItemNode, LevelNode, WallNode } from '@pascal-app/core/schema'
import { createSceneOperations, SceneBridge, type SceneOperations } from '@pascal-app/mcp'
import type {
  ProjectCreateOptions,
  ProjectStatus,
  SceneDeleteResult,
  SceneListOptions,
  SceneMeta,
  SceneSaveOptions,
  SceneStore,
  SceneWithGraph,
} from '@pascal-app/mcp/storage'
import type { ToolErrorPayload, ToolResult } from '../../helpers/errors'
import { createIsolatedSceneRuntime } from '../../helpers/scene'
import { createAiArchitectMcpServer } from '../../server'
import {
  handleCreateLightWell,
  handleCreateStair,
  handleUpdateLightWell,
  handleUpdateStair,
} from '../cross-floor'
import { handleAddFloor } from '../floors'
import { handleCreateOpening } from '../openings'
import { handleCreateProject } from '../project-lot'
import { handleCreateRoom, handleUpdateRoom } from '../rooms'
import { getCatalogEntries, ITEM_CATALOG } from './catalog'
import {
  handleCreateItem,
  handleListItems,
  handleRemoveItem,
  handleSearchItems,
  handleUpdateItem,
} from './index'

class MockSceneStore implements SceneStore {
  readonly backend = 'sqlite' as const
  readonly saveCalls: SceneSaveOptions[] = []
  failNextSave = false
  private readonly scenes = new Map<string, SceneWithGraph>()
  private counter = 0
  private clockTick = 0

  createProject = async (opts: ProjectCreateOptions): Promise<ProjectStatus> => {
    const id = opts.id ?? `proj_${++this.counter}`
    const now = this.nextTimestamp()
    return {
      id,
      projectId: id,
      name: opts.name,
      editorUrl: `https://example.com/projects/${id}`,
      url: `https://example.com/projects/${id}`,
      ownerId: opts.ownerId ?? null,
      thumbnailUrl: null,
      publishedVersion: null,
      latestVersion: null,
      draftVersion: null,
      browserVisibleVersion: null,
      version: 0,
      isEmpty: true,
      sizeBytes: 0,
      nodeCount: 0,
      graphHash: null,
      createdAt: now,
      updatedAt: now,
    }
  }

  async save(opts: SceneSaveOptions): Promise<SceneMeta> {
    if (this.failNextSave) {
      this.failNextSave = false
      throw new Error('storage offline')
    }
    this.saveCalls.push(opts)
    const id = opts.id ?? `proj_${++this.counter}`
    const existing = this.scenes.get(id)
    const now = this.nextTimestamp()
    const serialized = JSON.stringify(opts.graph)
    const record: SceneWithGraph = {
      id,
      name: opts.name,
      projectId: opts.projectId ?? id,
      thumbnailUrl: opts.thumbnailUrl ?? null,
      version: existing ? existing.version + 1 : 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ownerId: opts.ownerId ?? null,
      sizeBytes: serialized.length,
      nodeCount: Object.keys(opts.graph.nodes ?? {}).length,
      editorUrl: `https://example.com/projects/${id}`,
      url: `https://example.com/projects/${id}`,
      published: false,
      isDraft: opts.saveMode === 'draft',
      saveMode: opts.saveMode ?? 'draft',
      graphHash: `hash_${id}_${existing ? existing.version + 1 : 1}`,
      graph: JSON.parse(serialized),
    }
    this.scenes.set(id, record)
    const { graph: _graph, ...meta } = record
    return meta
  }

  async load(id: string): Promise<SceneWithGraph | null> {
    const rec = this.scenes.get(id)
    return rec ? { ...rec, graph: JSON.parse(JSON.stringify(rec.graph)) } : null
  }

  async list(opts?: SceneListOptions): Promise<SceneMeta[]> {
    const items = Array.from(this.scenes.values()).map(({ graph: _graph, ...meta }) => meta)
    return opts?.limit !== undefined ? items.slice(0, opts.limit) : items
  }

  async delete(id: string): Promise<SceneDeleteResult> {
    this.scenes.delete(id)
    return { deleted: true, hidden: false }
  }

  async rename(id: string, newName: string): Promise<SceneMeta> {
    const rec = this.scenes.get(id)
    if (!rec) throw new Error('not_found')
    rec.name = newName
    const { graph: _graph, ...meta } = rec
    return meta
  }

  private nextTimestamp(): string {
    this.clockTick++
    return `2026-12-06T10:00:${String(this.clockTick).padStart(2, '0')}.000Z`
  }
}

function parseError(result: ToolResult): ToolErrorPayload {
  expect('isError' in result && result.isError).toBe(true)
  return JSON.parse(result.content[0].text) as ToolErrorPayload
}

function getText(result: ToolResult): string {
  expect('isError' in result).toBe(false)
  return result.content[0].text
}

function assertNoInternalTerminology(text: string): void {
  const lower = text.toLowerCase()
  expect(lower).not.toContain('level')
  expect(lower).not.toContain('storey')
  expect(lower).not.toContain('parcel')
  expect(lower).not.toContain('scene')
  expect(lower).not.toContain('search_assets')
  expect(lower).not.toContain('add_object')
  expect(lower).not.toContain('get_zones')
  const sanitizedForErrorCodes = text.replace(/\bitem_too_tall\b/g, '')
  expect(sanitizedForErrorCodes).not.toMatch(
    /\b(?:level|site|bldg|zone|wall|door|win|slab|ceil|item|stair|fop|sep)_[A-Za-z0-9_-]+\b/,
  )
}

async function setupBasicHouse(operations: SceneOperations): Promise<void> {
  await handleCreateProject(operations, {
    name: 'Test House',
    lot: { width: 5, depth: 20 },
  })
  await handleCreateRoom(operations, {
    name: 'Living Room',
    floor: 0,
    bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
  })
  await handleCreateRoom(operations, {
    name: 'Kitchen',
    floor: 0,
    bss: { width: 'full', depth: 4.0, north_of: 'Living Room' },
  })
}

describe('Furniture & Items MCP tools (Group 6)', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('items-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('catalog & search_items', () => {
    it('exports 110 items typed as AssetCatalog excluding cabinet across 5 categories', () => {
      expect(Array.isArray(ITEM_CATALOG)).toBe(true)
      const entries = getCatalogEntries()
      expect(entries).toHaveLength(110)
      expect(entries.some((e) => e.id === 'cabinet')).toBe(false)

      const byCat = new Map<string, number>()
      for (const item of entries) {
        byCat.set(item.category, (byCat.get(item.category) ?? 0) + 1)
      }
      expect(byCat.get('furniture')).toBe(49)
      expect(byCat.get('kitchen')).toBe(14)
      expect(byCat.get('bathroom')).toBe(10)
      expect(byCat.get('appliance')).toBe(22)
      expect(byCat.get('outdoor')).toBe(15)
    })

    it('searches by keyword, filters by category, respects limit, and rejects invalid filters', async () => {
      const bedText = getText(await handleSearchItems(operations, { query: 'bed' }))
      expect(bedText).toContain('double-bed | Double Bed [furniture]')
      expect(bedText).toContain('bedside-table | Bedside Table [furniture]')
      expect(bedText).toContain('surface (0.48 m)')

      const outdoorText = getText(
        await handleSearchItems(operations, { category: 'outdoor', limit: 5 }),
      )
      expect(outdoorText).toContain('showing 5 of 15')

      const acText = getText(await handleSearchItems(operations, { query: 'air-conditioning' }))
      expect(acText).toContain('| wall')

      const fanText = getText(await handleSearchItems(operations, { query: 'ceiling-fan' }))
      expect(fanText).toContain('| ceiling')

      const badCat = parseError(await handleSearchItems(operations, { category: 'invalid' }))
      expect(badCat.code).toBe('invalid_parameter')

      const badLimit = parseError(await handleSearchItems(operations, { limit: 100 }))
      expect(badLimit.code).toBe('invalid_parameter')
    })
  })

  describe('create_item', () => {
    it('places floor items with against, in, <side>_of, from, and at without warnings', async () => {
      await setupBasicHouse(operations)

      // 1. against wall with defaults (align = center, facing = east into room)
      const sofaRes = getText(
        await handleCreateItem(operations, {
          asset: 'sofa',
          floor: 0,
          bss: { against: 'Living Room / west wall' },
        }),
      )
      assertNoInternalTerminology(sofaRes)
      expect(sofaRes).toContain('Created item "Sofa 1" (sofa) on floor 0:')
      expect(sofaRes).toContain('against Living Room / west wall, facing east.')
      expect(sofaRes).toContain(
        'BSS: {"against":"Living Room / west wall","align":"center","facing":"east"}',
      )
      expect(sofaRes).toContain('Defaults used: align = center, facing = east.')
      expect(sofaRes).toContain('0 new warnings.')

      const sofa = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'Sofa 1',
      )!
      expect(sofa.position[1]).toBe(0)
      // West wall centerline is -2.4, exterior thickness 0.2 -> inner face -2.3, sofa depth 1.01 -> center -1.795
      expect(sofa.position[0]).toBeCloseTo(-1.795, 2)
      expect(sofa.rotation[1]).toBeCloseTo(Math.PI / 2, 4) // east -> 90 deg

      // 2. against opposite east wall
      const tvStandRes = getText(
        await handleCreateItem(operations, {
          asset: 'tv-stand',
          floor: 0,
          bss: { against: 'Living Room / east wall' },
        }),
      )
      expect(tvStandRes).toContain('Created item "TV Stand 1" (tv-stand) on floor 0:')
      expect(tvStandRes).toContain('facing west')
      expect(tvStandRes).toContain('0 new warnings.')

      // 3. in room with align + gap
      const tableRes = getText(
        await handleCreateItem(operations, {
          asset: 'dining-table',
          floor: 0,
          bss: { in: 'Kitchen', align: 'center', facing: 'north' },
        }),
      )
      expect(tableRes).toContain('Created item "Dining Table 1" (dining-table) on floor 0:')
      expect(tableRes).toContain('0 new warnings.')

      // 4. <side>_of another item
      const lampRes = getText(
        await handleCreateItem(operations, {
          asset: 'floor-lamp',
          floor: 0,
          bss: { north_of: 'Sofa 1', gap: 0.2 },
        }),
      )
      expect(lampRes).toContain('Created item "Floor Lamp 1" (floor-lamp) on floor 0:')
      expect(lampRes).toContain('north_of "Sofa 1"')
      expect(lampRes).toContain('0 new warnings.')

      // 5. Outdoor item outside rooms using from: "lot south edge"
      const scooterRes = getText(
        await handleCreateItem(operations, {
          asset: 'scooter',
          floor: 0,
          bss: { from: 'lot south edge', gap: 0.5, align: 'east' },
        }),
      )
      expect(scooterRes).toContain('Created item "Scooter 1" (scooter) on floor 0:')
      expect(scooterRes).toContain('0 new warnings.')

      // 6. Fallback at: { x, z }
      const plantRes = getText(
        await handleCreateItem(operations, {
          asset: 'small-indoor-plant',
          floor: 0,
          bss: { at: { x: 1.5, z: 3.0 }, facing: 'south' },
        }),
      )
      expect(plantRes).toContain('Created item "Small Plant 1"')
      expect(plantRes).toContain('0 new warnings.')
    })

    it('places wall-attached items via placeItems with inward 0.05m push and technical elevation defaults', async () => {
      await setupBasicHouse(operations)

      const acRes = getText(
        await handleCreateItem(operations, {
          asset: 'air-conditioning',
          floor: 0,
          bss: { against: 'Living Room / west wall' },
        }),
      )
      assertNoInternalTerminology(acRes)
      expect(acRes).toContain('Created item "Air Conditioning 1" (air-conditioning) on floor 0:')
      expect(acRes).toContain('against Living Room / west wall, elevation 2.2 m.')
      expect(acRes).toContain(
        'BSS: {"against":"Living Room / west wall","align":"center","elevation":2.2}',
      )

      const ac = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'Air Conditioning 1',
      )!
      expect(ac.wallId).toBeDefined()
      expect(ac.wallT).toBeCloseTo(0.5, 2)
      expect(ac.position[1]).toBeCloseTo(2.2, 2)
      const hostWall = operations.getNode(ac.wallId as WallNode['id']) as WallNode
      expect(hostWall.type).toBe('wall')
      // Verify side selected faces into Living Room (+x from west wall at x = -2.4)
      const dx = hostWall.end[0] - hostWall.start[0]
      const dz = hostWall.end[1] - hostWall.start[1]
      const len = Math.hypot(dx, dz)
      const sign = ac.side === 'front' ? 1 : -1
      const normalX = (-dz / len) * sign
      expect(normalX).toBeGreaterThan(0.9)

      // Custom elevation rounded to 0.05
      const outletRes = getText(
        await handleCreateItem(operations, {
          asset: 'power-outlet-moa09g0o',
          floor: 0,
          bss: { against: 'Kitchen / north wall', align: 'west', offset: 0.5 },
        }),
      )
      expect(outletRes).toContain('elevation 0.3 m')
    })

    it('places ceiling-attached items on CeilingNode and rejects outdoor rooms with ceiling_not_found', async () => {
      await setupBasicHouse(operations)
      await handleCreateRoom(operations, {
        name: 'Backyard',
        floor: 0,
        bss: { width: 'full', depth: 3.0, north_of: 'Kitchen', outdoor: true },
      })

      const lampRes = getText(
        await handleCreateItem(operations, {
          asset: 'ceiling-lamp',
          floor: 0,
          bss: { in: 'Living Room' },
        }),
      )
      assertNoInternalTerminology(lampRes)
      expect(lampRes).toContain('Created item "Ceiling Lamp 1" (ceiling-lamp) on floor 0:')

      const lamp = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'Ceiling Lamp 1',
      )!
      const parent = operations.getNode(lamp.parentId as LevelNode['id'])
      expect(parent?.type).toBe('ceiling')

      const noCeilErr = parseError(
        await handleCreateItem(operations, {
          asset: 'recessed-light',
          floor: 0,
          bss: { in: 'Backyard' },
        }),
      )
      expect(noCeilErr.code).toBe('ceiling_not_found')
      assertNoInternalTerminology(JSON.stringify(noCeilErr))
    })

    it('places items on floor-standing item surfaces (including rotated host)', async () => {
      await setupBasicHouse(operations)

      getText(
        await handleCreateItem(operations, {
          asset: 'tv-stand',
          floor: 0,
          bss: { against: 'Living Room / east wall' },
        }),
      )

      const tvRes = getText(
        await handleCreateItem(operations, {
          asset: 'television',
          floor: 0,
          bss: { on: 'TV Stand 1', facing: 'west' },
        }),
      )
      assertNoInternalTerminology(tvRes)
      expect(tvRes).toContain('Created item "Television 1" (television) on floor 0:')
      expect(tvRes).toContain('on "TV Stand 1", facing west.')

      const tvStand = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'TV Stand 1',
      )!
      const tv = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'Television 1',
      )!
      expect(tv.parentId).toBe(tvStand.id)
      expect(tv.position[1]).toBeCloseTo(0.35, 2)
    })

    it('validates all error conditions and translates placeItems refusals without Pascal IDs', async () => {
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'sofa',
            floor: 0,
            bss: { in: 'Living Room' },
          }),
        ).code,
      ).toBe('no_active_project')

      await setupBasicHouse(operations)

      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'sofa',
            floor: 5,
            bss: { in: 'Living Room' },
          }),
        ).code,
      ).toBe('unknown_floor')

      const unknownAsset = parseError(
        await handleCreateItem(operations, {
          asset: 'soffa',
          floor: 0,
          bss: { in: 'Living Room' },
        }),
      )
      expect(unknownAsset.code).toBe('unknown_asset')
      expect(unknownAsset.fix).toContain('sofa')

      // Forbidden directions
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'sofa',
            floor: 0,
            bss: { in: 'Living Room', facing: 'left' },
          }),
        ).code,
      ).toBe('invalid_direction')
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'sofa',
            floor: 0,
            bss: { left_of: 'Kitchen' },
          }),
        ).code,
      ).toBe('invalid_direction')
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'air-conditioning',
            floor: 0,
            bss: { against: 'Living Room / front wall' },
          }),
        ).code,
      ).toBe('invalid_direction')

      // scale rejected
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'sofa',
            floor: 0,
            bss: { in: 'Living Room', scale: 2 },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // elevation only for wall-attached items
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'sofa',
            floor: 0,
            bss: { in: 'Living Room', elevation: 0.5 },
          }),
        ).code,
      ).toBe('invalid_parameter')
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'ceiling-lamp',
            floor: 0,
            bss: { in: 'Living Room', elevation: 2.5 },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // facing disallowed for wall-attached items
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'air-conditioning',
            floor: 0,
            bss: { against: 'Living Room / north wall', facing: 'south' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // against accepts "<room> / <side>" without trailing "wall" and normalizes to "<room> / <side> wall"
      const shortAgainst = getText(
        await handleCreateItem(operations, {
          asset: 'air-conditioning',
          floor: 0,
          bss: { against: 'Living Room / west' },
        }),
      )
      expect(shortAgainst).toContain('against Living Room / west wall, elevation 2.2 m.')
      expect(shortAgainst).toContain(
        'BSS: {"against":"Living Room / west wall","align":"center","elevation":2.2}',
      )

      // invalid against format (neither "<room> / <side>" nor "<room> / <side> wall")
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'air-conditioning',
            floor: 0,
            bss: { against: 'Living Room / north side' },
          }),
        ).code,
      ).toBe('invalid_placement')

      // wall item must use against
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'picture',
            floor: 0,
            bss: { in: 'Living Room' },
          }),
        ).code,
      ).toBe('invalid_placement')

      // ceiling item cannot use on
      getText(
        await handleCreateItem(operations, {
          asset: 'tv-stand',
          floor: 0,
          bss: { against: 'Living Room / east wall' },
        }),
      )
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'ceiling-lamp',
            floor: 0,
            bss: { on: 'TV Stand 1' },
          }),
        ).code,
      ).toBe('invalid_placement')

      // on non-surface item rejected
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'table-lamp',
            floor: 0,
            bss: { on: 'Small Indoor Plant 1' },
          }),
        ).code,
      ).toBe('unknown_name')
      getText(
        await handleCreateItem(operations, {
          asset: 'sofa',
          floor: 0,
          bss: { against: 'Living Room / west wall' },
        }),
      )
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'table-lamp',
            floor: 0,
            bss: { on: 'Sofa 1' },
          }),
        ).code,
      ).toBe('invalid_placement')

      // duplicate_name across room and item
      expect(
        parseError(
          await handleCreateItem(operations, {
            asset: 'cactus',
            floor: 0,
            name: 'Living Room',
            bss: { in: 'Living Room' },
          }),
        ).code,
      ).toBe('duplicate_name')

      // outside_rooms (indoor item placed outside all rooms)
      const outsideErr = parseError(
        await handleCreateItem(operations, {
          asset: 'double-bed',
          floor: 0,
          bss: { from: 'lot south edge', gap: 0.5 },
        }),
      )
      expect(outsideErr.code).toBe('outside_rooms')
      assertNoInternalTerminology(JSON.stringify(outsideErr))

      // blocks_door (door on Living Room / south wall, place sofa directly in front of it)
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', width: 0.9, height: 2.2 },
        }),
      )
      const doorErr = parseError(
        await handleCreateItem(operations, {
          asset: 'coffee-table',
          floor: 0,
          bss: { against: 'Living Room / south wall', align: 'center' },
        }),
      )
      expect(doorErr.code).toBe('blocks_door')
      expect(doorErr.message).toContain('Living Room / south door 1')
      assertNoInternalTerminology(JSON.stringify(doorErr))

      // too_large_for_room (create a 1.2 x 1.2 m WC and try placing a 2.06 x 1.01 m sofa)
      await handleCreateRoom(operations, {
        name: 'Small WC',
        floor: 0,
        bss: { width: 1.2, depth: 1.2, north_of: 'Kitchen', align: 'west' },
      })
      const largeErr = parseError(
        await handleCreateItem(operations, {
          asset: 'sofa',
          floor: 0,
          bss: { in: 'Small WC' },
        }),
      )
      expect(largeErr.code).toBe('too_large_for_room')
      expect(largeErr.message).toContain('Small WC')
      assertNoInternalTerminology(JSON.stringify(largeErr))

      // item_too_tall: shorten Living Room's west wall to 0.5 m; electric-panel is 0.98 m tall
      const floor0 = (operations.findNodes({ type: 'level' }) as LevelNode[])[0]!
      const westWall = (
        operations.findNodes({ type: 'wall', parentId: floor0.id }) as WallNode[]
      ).find((w) => Math.abs(w.start[0] - -2.4) < 0.02 && Math.abs(w.end[0] - -2.4) < 0.02)!
      operations.updateNode(westWall.id, { height: 0.5 })
      const tallErr = parseError(
        await handleCreateItem(operations, {
          asset: 'electric-panel',
          floor: 0,
          bss: { against: 'Living Room / west wall' },
        }),
      )
      expect(tallErr.code).toBe('item_too_tall')
      assertNoInternalTerminology(JSON.stringify(tallErr))
    })
  })

  describe('update_item, remove_item, list_items, and rename sync', () => {
    it('supports PUT update_item, blocks has_child_items, preserves item on refusal, and syncs renames', async () => {
      await setupBasicHouse(operations)
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', width: 0.9, height: 2.2 },
        }),
      )

      getText(
        await handleCreateItem(operations, {
          asset: 'tv-stand',
          floor: 0,
          bss: { against: 'Living Room / east wall', align: 'north', offset: 0.4 },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'television',
          floor: 0,
          bss: { on: 'TV Stand 1', facing: 'west' },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'indoor-plant',
          floor: 0,
          bss: { south_of: 'TV Stand 1', gap: 0.2 },
        }),
      )

      // 1. Reject updating TV Stand 1 while Television 1 rests on it
      const hasChildErr = parseError(
        await handleUpdateItem(operations, {
          name: 'TV Stand 1',
          bss: { against: 'Living Room / west wall' },
        }),
      )
      expect(hasChildErr.code).toBe('has_child_items')
      expect(hasChildErr.message).toContain('Television 1')

      // 2. Remove TV Stand 1 -> cascades Television 1 in 1 step, leaves Indoor Plant 1 alone
      const removeTvStand = getText(await handleRemoveItem(operations, { name: 'tv stand 1' }))
      expect(removeTvStand).toBe(
        'Removed item "TV Stand 1" (and 1 child item: "Television 1") from floor 0.\n0 new warnings.',
      )
      expect(operations.findNodes({ type: 'item' }).some((i) => i.name === 'Television 1')).toBe(
        false,
      )

      // 3. Re-create TV Stand 1 & a coffee table, verify PUT update + refusal rollback
      getText(
        await handleCreateItem(operations, {
          asset: 'tv-stand',
          floor: 0,
          bss: { against: 'Living Room / east wall', align: 'north', offset: 0.4 },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'floor-lamp',
          floor: 0,
          bss: { north_of: 'TV Stand 1', gap: 0.1 },
        }),
      )

      // Update TV Stand 1 into blocking the south door -> must fail AND preserve TV Stand 1
      const blockedUpdate = parseError(
        await handleUpdateItem(operations, {
          name: 'TV Stand 1',
          bss: { against: 'Living Room / south wall', align: 'center' },
        }),
      )
      expect(blockedUpdate.code).toBe('blocks_door')
      const preserved = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'TV Stand 1',
      )
      expect(preserved).toBeDefined()

      // Rename TV Stand 1 -> Media Console while keeping its position so Floor Lamp 1 stays north_of it
      const renamedRes = getText(
        await handleUpdateItem(operations, {
          name: 'TV Stand 1',
          new_name: 'Media Console',
          bss: { against: 'Living Room / east wall', align: 'north', offset: 0.4 },
        }),
      )
      assertNoInternalTerminology(renamedRes)
      expect(renamedRes).toContain('Updated item "TV Stand 1" -> "Media Console"')

      // Check Floor Lamp 1's north_of synced to "Media Console"
      const listAfterItemRename = getText(await handleListItems(operations, { floor: 0 }))
      expect(listAfterItemRename).toContain('"north_of":"Media Console"')

      // PUT update Media Console to align: "center" (drops old offset 0.4)
      const updatedRes = getText(
        await handleUpdateItem(operations, {
          name: 'Media Console',
          bss: { against: 'Living Room / east wall', align: 'center' },
        }),
      )
      assertNoInternalTerminology(updatedRes)
      expect(updatedRes).toContain(
        'BSS: {"against":"Living Room / east wall","align":"center","facing":"west"}',
      )
    })

    it('syncs room, stair, and light well renames into ItemNode metadata.bss and reconciles drifted geometry', async () => {
      await setupBasicHouse(operations)
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Upper Hall',
        floor: 1,
        bss: { above: 'Living Room' },
      })
      getText(
        await handleCreateStair(operations, {
          name: 'Main Stair',
          floor: 0,
          bss: { in: 'Living Room', align: 'east', layout: 'straight', climb: 'north' },
        }),
      )
      getText(
        await handleCreateLightWell(operations, {
          name: 'Atrium',
          floor: 1,
          bss: { width: 1.2, depth: 1.2, in: 'Upper Hall', align: 'west' },
        }),
      )

      getText(
        await handleCreateItem(operations, {
          asset: 'sofa',
          floor: 0,
          bss: { against: 'Living Room / west wall' },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'floor-lamp',
          floor: 0,
          bss: { west_of: 'Main Stair', gap: 0.2 },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'indoor-plant',
          floor: 1,
          bss: { south_of: 'Atrium', gap: 0.2 },
        }),
      )

      // Rename room, stair, and light well
      getText(
        await handleUpdateRoom(operations, {
          name: 'Living Room',
          new_name: 'Front Lounge',
        }),
      )
      getText(
        await handleUpdateStair(operations, {
          name: 'Main Stair',
          new_name: 'Grand Stair',
        }),
      )
      getText(
        await handleUpdateLightWell(operations, {
          name: 'Atrium',
          new_name: 'Sky Well',
        }),
      )

      const listAll = getText(await handleListItems(operations, {}))
      assertNoInternalTerminology(listAll)
      expect(listAll).toContain('"against":"Front Lounge / west wall"')
      expect(listAll).toContain('"west_of":"Grand Stair"')
      expect(listAll).toContain('"south_of":"Sky Well"')

      // Filter list_items by room and category
      const loungeList = getText(
        await handleListItems(operations, { room: 'Front Lounge', category: 'furniture' }),
      )
      expect(loungeList).toContain('"Sofa 1"')
      expect(loungeList).not.toContain('"Indoor Plant 1"')

      // Simulate 3D editor drag on Sofa 1 -> list_items reconciles to fallback at: { x, z }
      const sofa = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'Sofa 1',
      )!
      operations.updateNode(sofa.id, { position: [0.5, 0, 4.5] })
      const driftedList = getText(await handleListItems(operations, { floor: 0 }))
      expect(driftedList).toContain('"at":{"x":0.5,"z":4.5}')
    })

    it('rejects placing an item inside a nested hole with in + align center, while allowing valid remaining corners', async () => {
      await handleCreateProject(operations, {
        name: 'Holed Room Items',
        lot: { width: 6, depth: 10 },
      })
      await handleCreateRoom(operations, {
        name: 'Living & Kitchen',
        bss: { width: 'full', depth: 6.0, from: 'lot south edge', gap: 1.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Elevator Shaft',
        bss: { in: 'Living & Kitchen', width: 2.0, depth: 2.0, align: 'center' },
      })

      // Center of Living & Kitchen falls inside Elevator Shaft hole -> rejected cleanly
      const centerErr = parseError(
        await handleCreateItem(operations, {
          asset: 'coffee-table',
          floor: 0,
          bss: { in: 'Living & Kitchen', align: 'center' },
        }),
      )
      expect(centerErr.code).toBe('invalid_placement')

      // Placing in south-west corner with gap lands cleanly in remaining floor area
      const cornerOk = getText(
        await handleCreateItem(operations, {
          asset: 'indoor-plant',
          floor: 0,
          bss: { in: 'Living & Kitchen', align: 'south-west', gap: 0.3 },
        }),
      )
      expect(cornerOk).toContain('Created item')
      expect(cornerOk).toContain('0 new warnings.')
    })
  })

  describe('MCP protocol integration', () => {
    it('registers all 5 Group 6 tools cleanly and executes end-to-end without Pascal terminology', async () => {
      const isolatedBridge = new SceneBridge({
        runtime: createIsolatedSceneRuntime('items-e2e'),
      })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const itemTools = listed.tools.filter((t) =>
          ['search_items', 'create_item', 'update_item', 'remove_item', 'list_items'].includes(
            t.name,
          ),
        )
        expect(itemTools).toHaveLength(5)
        for (const tool of itemTools) {
          assertNoInternalTerminology(JSON.stringify(tool))
        }

        await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E Items House', lot: { width: 5, depth: 20 } },
        })
        await client.callTool({
          name: 'create_room',
          arguments: {
            name: 'Living Room',
            bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
          },
        })

        const searchRes = await client.callTool({
          name: 'search_items',
          arguments: { query: 'sofa', limit: 3 },
        })
        expect(searchRes.isError).toBeFalsy()
        const searchText = (searchRes.content as Array<{ text: string }>)[0]!.text
        expect(searchText).toContain('sofa | Sofa')

        const createRes = await client.callTool({
          name: 'create_item',
          arguments: {
            asset: 'sofa',
            floor: 0,
            bss: { against: 'Living Room / west wall' },
          },
        })
        expect(createRes.isError).toBeFalsy()
        const createText = (createRes.content as Array<{ text: string }>)[0]!.text
        expect(createText).toContain('Created item "Sofa 1"')
        assertNoInternalTerminology(createText)
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
