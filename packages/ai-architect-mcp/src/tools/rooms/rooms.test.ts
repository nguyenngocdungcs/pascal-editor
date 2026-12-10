// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type {
  CeilingNode,
  SeparatorNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core/schema'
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
import { handleAddFloor } from '../floors'
import { handleCreateItem, handleListItems } from '../items'
import { handleCreateOpening, handleListOpenings } from '../openings'
import { handleCreateProject } from '../project-lot'
import { handleCheckDesign } from '../read-check'
import { handleCreateRoom, handleListRooms, handleRemoveRoom, handleUpdateRoom } from './index'

class MockSceneStore implements SceneStore {
  readonly backend = 'sqlite' as const
  readonly saveCalls: SceneSaveOptions[] = []
  private readonly scenes = new Map<string, SceneWithGraph>()
  private counter = 0
  private clockTick = 0
  failNextSave = false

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
      throw new Error('database write failed')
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
    return `2026-12-03T10:00:${String(this.clockTick).padStart(2, '0')}.000Z`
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
  expect(text).not.toMatch(/\b(level|site|bldg|zone|wall|slab|ceil)_[A-Za-z0-9_-]+\b/)
}

function getRoom(operations: SceneOperations, name: string): ZoneNode {
  const zones = operations.findNodes({ type: 'zone' }) as ZoneNode[]
  const match = zones.find((z) => z.name.toLowerCase() === name.toLowerCase())
  expect(match).toBeDefined()
  return match!
}

function boundsOf(zone: ZoneNode) {
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of zone.polygon) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }
  return {
    minX: Number(minX.toFixed(2)),
    maxX: Number(maxX.toFixed(2)),
    minZ: Number(minZ.toFixed(2)),
    maxZ: Number(maxZ.toFixed(2)),
  }
}

describe('Room MCP tools (Group 3)', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('rooms-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('create_room', () => {
    it('returns no_active_project when no project is open', async () => {
      const err = parseError(
        await handleCreateRoom(operations, {
          name: 'Living Room',
          bss: { width: 'full', depth: 5, from: 'lot south edge' },
        }),
      )
      expect(err.code).toBe('no_active_project')
      assertNoInternalTerminology(JSON.stringify(err))
    })

    it('creates a room with from + gap, width: "full", 0.2m exterior / 0.1m interior walls, and saves draft', async () => {
      await handleCreateProject(operations, {
        name: 'Townhouse 5x20',
        lot: { width: 5, depth: 20 },
      })
      const savesBefore = store.saveCalls.length

      const text = getText(
        await handleCreateRoom(operations, {
          name: 'Living Room',
          bss: { width: 'full', depth: 5.02, from: 'lot south edge', gap: 3.0 },
        }),
      )
      expect(text).toContain('Created "Living Room" on floor 0: 4.8 x 5.0 m (24.0 m²).')
      expect(text).toContain('BSS: {"width":"full","depth":5,"from":"lot south edge","gap":3}')
      expect(text).toContain('0 new warnings.')
      assertNoInternalTerminology(text)

      const living = getRoom(operations, 'Living Room')
      expect(living.metadata?.bss).toEqual({
        width: 'full',
        depth: 5,
        from: 'lot south edge',
        gap: 3,
      })
      expect(boundsOf(living)).toEqual({ minX: -2.4, maxX: 2.4, minZ: 2, maxZ: 7 })

      // West and East walls lie on lot boundary -> 0.2 m; North and South walls are inside -> 0.1 m
      const walls = operations.findNodes({ type: 'wall' }) as WallNode[]
      expect(walls).toHaveLength(4)
      const westWall = walls.find(
        (w) => Math.abs(w.start[0] + 2.4) < 1e-3 && Math.abs(w.end[0] + 2.4) < 1e-3,
      )
      const northWall = walls.find(
        (w) => Math.abs(w.start[1] - 2) < 1e-3 && Math.abs(w.end[1] - 2) < 1e-3,
      )
      expect(westWall?.thickness).toBe(0.2)
      expect(northWall?.thickness).toBe(0.1)

      expect(store.saveCalls).toHaveLength(savesBefore + 1)
      expect(store.saveCalls.at(-1)?.saveMode).toBe('draft')
      expect(store.saveCalls.at(-1)?.operation).toBe('create_room')
    })

    it('supports *_of + align (west, east, center, north, south) and depth: "full" sharing walls cleanly', async () => {
      await handleCreateProject(operations, {
        name: 'Layout House',
        lot: { width: 5, depth: 20 },
      })

      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })

      // West-aligned room north of Living Room
      const kitchenText = getText(
        await handleCreateRoom(operations, {
          name: 'Kitchen',
          bss: { width: 3.0, depth: 4.0, north_of: 'Living Room', align: 'west' },
        }),
      )
      expect(kitchenText).toContain('Created "Kitchen" on floor 0: 3.0 x 4.0 m (12.0 m²).')
      const kitchen = getRoom(operations, 'Kitchen')
      expect(boundsOf(kitchen)).toEqual({ minX: -2.4, maxX: 0.6, minZ: -2, maxZ: 2 })

      // East of Kitchen, aligned south, filling remaining width ("full")
      const wcText = getText(
        await handleCreateRoom(operations, {
          name: 'WC',
          bss: { width: 'full', depth: 2.0, east_of: 'Kitchen', align: 'south' },
        }),
      )
      expect(wcText).toContain('Created "WC" on floor 0: 1.8 x 2.0 m (3.6 m²).')
      const wc = getRoom(operations, 'WC')
      expect(boundsOf(wc)).toEqual({ minX: 0.6, maxX: 2.4, minZ: 0, maxZ: 2 })

      // West of WC? Let's test west_of with align: north, and center align
      const storageText = getText(
        await handleCreateRoom(operations, {
          name: 'Storage',
          bss: { width: 1.8, depth: 2.0, north_of: 'WC', align: 'east' },
        }),
      )
      expect(storageText).toContain('Created "Storage" on floor 0: 1.8 x 2.0 m (3.6 m²).')
      expect(boundsOf(getRoom(operations, 'Storage'))).toEqual({
        minX: 0.6,
        maxX: 2.4,
        minZ: -2,
        maxZ: 0,
      })

      // North of Kitchen filling full remaining depth to lot north edge (-9.9)
      const gardenText = getText(
        await handleCreateRoom(operations, {
          name: 'Back Hall',
          bss: { width: 2.0, depth: 'full', north_of: 'Kitchen', align: 'center' },
        }),
      )
      expect(gardenText).toContain('Created "Back Hall" on floor 0: 2.0 x 7.9 m (15.8 m²).')
      const backHall = getRoom(operations, 'Back Hall')
      expect(boundsOf(backHall)).toEqual({ minX: -1.9, maxX: 0.1, minZ: -9.9, maxZ: -2 })
    })

    it('supports above (inherited and overridden dimensions), at, outdoor, roof floor, and mezzanine', async () => {
      await handleCreateProject(operations, {
        name: 'Multi-floor House',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, { height: 5.2 }) // floor 1
      await handleAddFloor(operations, { kind: 'roof' }) // roof

      // Outdoor front yard using from lot south edge gap 0
      const yardText = getText(
        await handleCreateRoom(operations, {
          name: 'Front Yard',
          bss: { width: 'full', depth: 3.0, from: 'lot south edge', outdoor: true },
        }),
      )
      expect(yardText).toContain('Created "Front Yard" on floor 0: 4.8 x 3.0 m (14.4 m²).')
      const yard = getRoom(operations, 'Front Yard')
      expect(yard.hasCeiling).toBe(false)
      expect(boundsOf(yard)).toEqual({ minX: -2.4, maxX: 2.4, minZ: 7, maxZ: 10 })

      // Living room north_of Front Yard
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 6.0, north_of: 'Front Yard' },
      })
      expect(boundsOf(getRoom(operations, 'Living Room'))).toEqual({
        minX: -2.4,
        maxX: 2.4,
        minZ: 1,
        maxZ: 7,
      })

      // Mezzanine inside Living Room (z = [4, 7])
      const mezText = getText(
        await handleCreateRoom(operations, {
          name: 'Mezzanine Study',
          floor: 0,
          bss: {
            mezzanine: true,
            host_room: 'Living Room',
            width: 'full',
            depth: 3.0,
            from: 'lot south edge',
            gap: 3.0,
          },
        }),
      )
      expect(mezText).toContain('Created "Mezzanine Study" on floor 0: 4.8 x 3.0 m (14.4 m²).')
      const mez = getRoom(operations, 'Mezzanine Study')
      expect(mez.floor?.support).toBe('open')
      expect(mez.hostZoneId).toBe(getRoom(operations, 'Living Room').id)

      // Floor 1: Bedroom 1 above Living Room (inherited width & depth)
      const bed1Text = getText(
        await handleCreateRoom(operations, {
          name: 'Bedroom 1',
          floor: 1,
          bss: { above: 'Living Room' },
        }),
      )
      expect(bed1Text).toContain('Created "Bedroom 1" on floor 1: 4.8 x 6.0 m (28.8 m²).')
      expect(boundsOf(getRoom(operations, 'Bedroom 1'))).toEqual({
        minX: -2.4,
        maxX: 2.4,
        minZ: 1,
        maxZ: 7,
      })

      // Update mezzanine size inside host room (z = [3, 7]) using full BSS (PUT)
      const mezUpdated = getText(
        await handleUpdateRoom(operations, {
          name: 'Mezzanine Study',
          bss: {
            mezzanine: true,
            host_room: 'Living Room',
            width: 'full',
            depth: 4.0,
            from: 'lot south edge',
            gap: 3.0,
          },
        }),
      )
      expect(mezUpdated).toContain('Updated "Mezzanine Study" on floor 0: 4.8 x 4.0 m (19.2 m²).')
      expect(boundsOf(getRoom(operations, 'Mezzanine Study'))).toEqual({
        minX: -2.4,
        maxX: 2.4,
        minZ: 3,
        maxZ: 7,
      })

      // Extending mezzanine outside host room is rejected cleanly
      expect(
        parseError(
          await handleUpdateRoom(operations, {
            name: 'Mezzanine Study',
            bss: {
              mezzanine: true,
              host_room: 'Living Room',
              width: 'full',
              depth: 7.0,
              from: 'lot south edge',
              gap: 3.0,
            },
          }),
        ).code,
      ).toBe('invalid_placement')

      // Roof floor: Altar Room using at fallback coordinates (0.1 m from W, 3.0 m from S)
      const altarText = getText(
        await handleCreateRoom(operations, {
          name: 'Altar Room',
          floor: 'roof',
          bss: { width: 3.0, depth: 3.0, at: { x: 0.1, z: 3.0 } },
        }),
      )
      expect(altarText).toContain('Created "Altar Room" on roof floor: 3.0 x 3.0 m (9.0 m²).')
      expect(boundsOf(getRoom(operations, 'Altar Room'))).toEqual({
        minX: -2.4,
        maxX: 0.6,
        minZ: 4,
        maxZ: 7,
      })
    })

    it('rejects invalid_direction, invalid_placement, invalid_size, duplicate_name, unknown_floor, unknown_name', async () => {
      await handleCreateProject(operations, {
        name: 'Validation House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })

      const savesBefore = store.saveCalls.length

      // Forbidden direction words in key, from, align
      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2, left_of: 'Living Room' },
          }),
        ).code,
      ).toBe('invalid_direction')

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2, from: 'lot front edge' },
          }),
        ).code,
      ).toBe('invalid_direction')

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2, north_of: 'Living Room', align: 'right' },
          }),
        ).code,
      ).toBe('invalid_direction')

      // Missing anchor & conflicting anchors
      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2 },
          }),
        ).code,
      ).toBe('invalid_placement')

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2, north_of: 'Living Room', from: 'lot north edge' },
          }),
        ).code,
      ).toBe('invalid_placement')

      // Incompatible align
      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2, north_of: 'Living Room', align: 'north' },
          }),
        ).code,
      ).toBe('invalid_placement')

      // Mezzanine without host_room
      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 2, depth: 2, from: 'lot south edge', mezzanine: true },
          }),
        ).code,
      ).toBe('invalid_placement')

      // Invalid size (< 0.6 or bad string)
      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 0.55, depth: 2, from: 'lot south edge' },
          }),
        ).code,
      ).toBe('invalid_size')

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            bss: { width: 'half', depth: 2, from: 'lot south edge' },
          }),
        ).code,
      ).toBe('invalid_size')

      // Duplicate name (case-insensitive)
      const dupErr = parseError(
        await handleCreateRoom(operations, {
          name: 'living room',
          bss: { width: 'full', depth: 3, north_of: 'Living Room' },
        }),
      )
      expect(dupErr.code).toBe('duplicate_name')

      // Unknown floor
      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'R',
            floor: 5,
            bss: { width: 2, depth: 2, from: 'lot south edge' },
          }),
        ).code,
      ).toBe('unknown_floor')

      // Unknown anchor room
      const unknownErr = parseError(
        await handleCreateRoom(operations, {
          name: 'R',
          bss: { width: 2, depth: 2, north_of: 'Livng Room' },
        }),
      )
      expect(unknownErr.code).toBe('unknown_name')
      expect(unknownErr.fix).toContain('Living Room')

      expect(store.saveCalls).toHaveLength(savesBefore)
    })
  })

  describe('update_room', () => {
    it('replaces full bss (PUT), drops omitted old keys like gap, and translates cleanly', async () => {
      await handleCreateProject(operations, {
        name: 'Update House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0, align: 'west' },
      })

      // Incomplete BSS missing placement anchor is rejected under PUT semantics
      expect(
        parseError(
          await handleUpdateRoom(operations, {
            name: 'Living Room',
            bss: { depth: 5.5 },
          }),
        ).code,
      ).toBe('invalid_placement')

      // Full PUT update: depth 5.0 -> 5.5, keeping gap 3.0
      const resized = getText(
        await handleUpdateRoom(operations, {
          name: 'Living Room',
          bss: { width: 'full', depth: 5.5, from: 'lot south edge', gap: 3.0, align: 'west' },
        }),
      )
      expect(resized).toContain('Updated "Living Room" on floor 0: 4.8 x 5.5 m (26.4 m²).')
      expect(resized).toContain('"depth":5.5')
      expect(resized).toContain('"from":"lot south edge"')
      expect(boundsOf(getRoom(operations, 'Living Room'))).toEqual({
        minX: -2.4,
        maxX: 2.4,
        minZ: 1.5,
        maxZ: 7,
      })

      // Full PUT update omitting `gap` clears the previous gap (no stale keys carried over)
      const moved = getText(
        await handleUpdateRoom(operations, {
          name: 'Living Room',
          bss: { width: 'full', depth: 5.5, at: { x: 0.1, z: 4.0 } },
        }),
      )
      expect(moved).toContain('Updated "Living Room" on floor 0: 4.8 x 5.5 m (26.4 m²).')
      const updatedBss = getRoom(operations, 'Living Room').metadata?.bss as Record<string, unknown>
      expect(updatedBss.from).toBeUndefined()
      expect(updatedBss.gap).toBeUndefined()
      expect(updatedBss.align).toBeUndefined()
      expect(updatedBss.at).toEqual({ x: 0.1, z: 4 })
      expect(boundsOf(getRoom(operations, 'Living Room'))).toEqual({
        minX: -2.4,
        maxX: 2.4,
        minZ: 0.5,
        maxZ: 6,
      })
    })

    it('renames a room and syncs metadata.bss references on dependent rooms', async () => {
      await handleCreateProject(operations, {
        name: 'Rename Sync House',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4, north_of: 'Living Room' },
      })
      await handleCreateRoom(operations, {
        name: 'Bedroom 1',
        floor: 1,
        bss: { above: 'Living Room' },
      })

      const res = getText(
        await handleUpdateRoom(operations, {
          name: 'living room',
          new_name: 'Lounge',
        }),
      )
      expect(res).toContain('Updated "Lounge" on floor 0: 4.8 x 5.0 m (24.0 m²).')

      expect(getRoom(operations, 'Kitchen').metadata?.bss).toMatchObject({
        north_of: 'Lounge',
      })
      expect(getRoom(operations, 'Bedroom 1').metadata?.bss).toMatchObject({
        above: 'Lounge',
      })
    })

    it('returns nothing_to_update, unknown_name, duplicate_name, invalid_direction', async () => {
      await handleCreateProject(operations, {
        name: 'Error Update House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge' },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4, north_of: 'Living Room' },
      })

      expect(parseError(await handleUpdateRoom(operations, { name: 'Living Room' })).code).toBe(
        'nothing_to_update',
      )
      expect(
        parseError(await handleUpdateRoom(operations, { name: 'Living Room', bss: {} })).code,
      ).toBe('nothing_to_update')
      expect(
        parseError(await handleUpdateRoom(operations, { name: 'Missing', new_name: 'X' })).code,
      ).toBe('unknown_name')
      expect(
        parseError(await handleUpdateRoom(operations, { name: 'Living Room', new_name: 'kitchen' }))
          .code,
      ).toBe('duplicate_name')
      expect(
        parseError(
          await handleUpdateRoom(operations, {
            name: 'Living Room',
            bss: { align: 'left' },
          }),
        ).code,
      ).toBe('invalid_direction')
    })
  })

  describe('remove_room', () => {
    it('removes a room while keeping shared walls intact for adjacent rooms', async () => {
      await handleCreateProject(operations, {
        name: 'Remove Room House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4, north_of: 'Living Room' },
      })

      expect(operations.findNodes({ type: 'wall' })).toHaveLength(7)

      const text = getText(await handleRemoveRoom(operations, { name: 'kitchen' }))
      expect(text).toBe('Removed "Kitchen" from floor 0.\n0 new warnings.')
      assertNoInternalTerminology(text)

      // Living Room and its 4 enclosing walls (including the shared north wall) remain intact
      const remainingRooms = operations.findNodes({ type: 'zone' }) as ZoneNode[]
      expect(remainingRooms).toHaveLength(1)
      expect(remainingRooms[0]?.name).toBe('Living Room')
      expect(operations.findNodes({ type: 'wall' })).toHaveLength(4)
    })

    it('returns unknown_name for nonexistent room', async () => {
      await handleCreateProject(operations, { name: 'Empty', lot: { width: 5, depth: 20 } })
      expect(parseError(await handleRemoveRoom(operations, { name: 'Garage' })).code).toBe(
        'unknown_name',
      )
    })

    it('rolls back remove_room when storage save fails', async () => {
      await handleCreateProject(operations, { name: 'Rollback Room', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge' },
      })
      store.failNextSave = true
      const err = parseError(await handleRemoveRoom(operations, { name: 'Living Room' }))
      expect(err.code).toBe('storage_unavailable')
      expect(operations.findNodes({ type: 'zone' })).toHaveLength(1)
    })
  })

  describe('list_rooms', () => {
    it('lists rooms ordered by floor bottom-up, south-to-north, west-to-east and reconciles stale BSS', async () => {
      await handleCreateProject(operations, {
        name: 'Nhà phố 5x20m',
        lot: { width: 5, depth: 20 },
      })

      expect(getText(await handleListRooms(operations))).toBe(
        'No rooms found. Call create_room to add one.',
      )

      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 2.4, depth: 4, north_of: 'Living Room', align: 'west' },
      })
      await handleCreateRoom(operations, {
        name: 'Dining',
        bss: { width: 2.4, depth: 4, east_of: 'Kitchen', align: 'south' },
      })
      await handleCreateRoom(operations, {
        name: 'Bedroom 1',
        floor: 1,
        bss: { above: 'Living Room' },
      })

      const savesBefore = store.saveCalls.length
      const listText = getText(await handleListRooms(operations))
      expect(listText).toContain('4 rooms in "Nhà phố 5x20m":')
      // Order on floor 0: Living Room (south) -> Kitchen (north, west) -> Dining (north, east)
      const idxLiving = listText.indexOf('- "Living Room"')
      const idxKitchen = listText.indexOf('- "Kitchen"')
      const idxDining = listText.indexOf('- "Dining"')
      const idxBed = listText.indexOf('- "Bedroom 1"')
      expect(idxLiving).toBeGreaterThan(-1)
      expect(idxKitchen).toBeGreaterThan(idxLiving)
      expect(idxDining).toBeGreaterThan(idxKitchen)
      expect(idxBed).toBeGreaterThan(idxDining)
      expect(store.saveCalls).toHaveLength(savesBefore)

      // Floor filter
      const floor1Only = getText(await handleListRooms(operations, { floor: 1 }))
      expect(floor1Only).toContain('1 room in "Nhà phố 5x20m":')
      expect(floor1Only).toContain('Bedroom 1')
      expect(floor1Only).not.toContain('Floor 0')
      expect(floor1Only).not.toContain('- "Living Room"')

      // Stale BSS fallback: remove Living Room so Kitchen (north_of: Living Room) and Bedroom 1 (above: Living Room) lose anchor
      await handleRemoveRoom(operations, { name: 'Living Room' })
      const afterDeleteText = getText(await handleListRooms(operations))
      // Kitchen and Bedroom 1 now fall back to computed `at` + `width` + `depth`
      expect(afterDeleteText).toContain('"at":{"x":0.1,"z":8}')
      expect(afterDeleteText).toContain('"at":{"x":0.1,"z":3}')
    })
  })

  describe('open_sides', () => {
    it('splits a shared 4.8 m wall into a 3.8 m wall and 1.0 m separator, keeping distinct rooms with floors/ceilings and 0 warnings', async () => {
      await handleCreateProject(operations, {
        name: 'Open Sides House',
        lot: { width: 5, depth: 20 },
      })

      await handleCreateRoom(operations, {
        name: 'Sảnh thang',
        bss: { width: 'full', depth: 3.0, from: 'lot south edge', gap: 3.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Phòng ngủ 4',
        bss: { width: 3.8, depth: 3.0, north_of: 'Sảnh thang', align: 'west' },
      })
      const hallText = getText(
        await handleCreateRoom(operations, {
          name: 'Hành lang sau 2',
          bss: {
            width: 1.0,
            depth: 3.0,
            north_of: 'Sảnh thang',
            align: 'east',
            open_sides: ['SOUTH', 'south'],
          },
        }),
      )
      expect(hallText).toContain('"open_sides":["south"]')
      expect(hallText).toContain('0 new warnings.')

      const walls = operations.findNodes({ type: 'wall' }) as WallNode[]
      const seps = operations.findNodes({ type: 'separator' }) as SeparatorNode[]
      expect(seps).toHaveLength(1)
      const sepMinX = Math.min(seps[0]!.start[0], seps[0]!.end[0])
      const sepMaxX = Math.max(seps[0]!.start[0], seps[0]!.end[0])
      expect(sepMinX).toBeCloseTo(1.4, 3)
      expect(sepMaxX).toBeCloseTo(2.4, 3)
      expect(seps[0]!.start[1]).toBeCloseTo(4.0, 3)
      expect(seps[0]!.end[1]).toBeCloseTo(4.0, 3)

      // 3.8 m wall along z = 4.0 remains a WallNode for Phòng ngủ 4
      const sharedWalls = walls.filter(
        (w) => Math.abs(w.start[1] - 4.0) < 1e-2 && Math.abs(w.end[1] - 4.0) < 1e-2,
      )
      expect(sharedWalls).toHaveLength(1)
      const wMinX = Math.min(sharedWalls[0]!.start[0], sharedWalls[0]!.end[0])
      const wMaxX = Math.max(sharedWalls[0]!.start[0], sharedWalls[0]!.end[0])
      expect(wMinX).toBeCloseTo(-2.4, 3)
      expect(wMaxX).toBeCloseTo(1.4, 3)

      // All 3 rooms remain distinct ZoneNodes with slabs and ceilings
      const zones = operations.findNodes({ type: 'zone' }) as ZoneNode[]
      expect(zones).toHaveLength(3)
      const ceilings = operations.findNodes({ type: 'ceiling' }) as CeilingNode[]
      expect(ceilings).toHaveLength(3)
      const slabs = operations.findNodes({ type: 'slab' }) as SlabNode[]
      const slabZoneIds = new Set(slabs.flatMap((s) => s.zoneIds ?? []))
      for (const z of zones) {
        expect(slabZoneIds.has(z.id)).toBe(true)
        expect(ceilings.some((c) => c.zoneId === z.id)).toBe(true)
      }

      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('preserves open_sides separator when adjacent room is updated or created later', async () => {
      await handleCreateProject(operations, {
        name: 'Shared Edge Order',
        lot: { width: 5, depth: 20 },
      })

      // Create hallway with open_sides first, then adjacent room later
      await handleCreateRoom(operations, {
        name: 'Hành lang sau 2',
        bss: { width: 1.0, depth: 3.0, at: { x: 3.9, z: 6.0 }, open_sides: ['south'] },
      })
      await handleCreateRoom(operations, {
        name: 'Phòng ngủ 4',
        bss: { width: 3.8, depth: 3.0, west_of: 'Hành lang sau 2', align: 'south' },
      })
      await handleCreateRoom(operations, {
        name: 'Sảnh thang',
        bss: { width: 'full', depth: 3.0, south_of: 'Phòng ngủ 4', align: 'west' },
      })

      let seps = operations.findNodes({ type: 'separator' }) as SeparatorNode[]
      expect(seps).toHaveLength(1)
      expect(Math.min(seps[0]!.start[0], seps[0]!.end[0])).toBeCloseTo(1.4, 3)
      expect(Math.max(seps[0]!.start[0], seps[0]!.end[0])).toBeCloseTo(2.4, 3)

      // Update adjacent room Sảnh thang (increase depth 3.0 -> 3.5) -> hallway's south edge stays open
      const updated = getText(
        await handleUpdateRoom(operations, {
          name: 'Sảnh thang',
          bss: { width: 'full', depth: 3.5, south_of: 'Phòng ngủ 4', align: 'west' },
        }),
      )
      expect(updated).toContain('0 new warnings.')

      seps = operations.findNodes({ type: 'separator' }) as SeparatorNode[]
      expect(seps).toHaveLength(1)
      expect(Math.min(seps[0]!.start[0], seps[0]!.end[0])).toBeCloseTo(1.4, 3)
      expect(Math.max(seps[0]!.start[0], seps[0]!.end[0])).toBeCloseTo(2.4, 3)
      expect(seps[0]!.start[1]).toBeCloseTo(4.0, 3)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('adds and removes open_sides via update_room (PUT) cleanly', async () => {
      await handleCreateProject(operations, {
        name: 'Toggle Open Sides',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Sảnh thang',
        bss: { width: 'full', depth: 3.0, from: 'lot south edge', gap: 3.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Phòng ngủ 4',
        bss: { width: 3.8, depth: 3.0, north_of: 'Sảnh thang', align: 'west' },
      })
      await handleCreateRoom(operations, {
        name: 'Hành lang sau 2',
        bss: { width: 1.0, depth: 3.0, north_of: 'Sảnh thang', align: 'east' },
      })

      expect(operations.findNodes({ type: 'separator' })).toHaveLength(0)

      // Add open_sides: ["south"]
      const opened = getText(
        await handleUpdateRoom(operations, {
          name: 'Hành lang sau 2',
          bss: {
            width: 1.0,
            depth: 3.0,
            north_of: 'Sảnh thang',
            align: 'east',
            open_sides: ['south'],
          },
        }),
      )
      expect(opened).toContain('"open_sides":["south"]')
      expect(operations.findNodes({ type: 'separator' })).toHaveLength(1)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // Remove open_sides in PUT update -> wall is restored and separator removed
      const closed = getText(
        await handleUpdateRoom(operations, {
          name: 'Hành lang sau 2',
          bss: {
            width: 1.0,
            depth: 3.0,
            north_of: 'Sảnh thang',
            align: 'east',
          },
        }),
      )
      expect(closed).not.toContain('open_sides')
      expect(operations.findNodes({ type: 'separator' })).toHaveLength(0)

      const wallsAtZ4 = (operations.findNodes({ type: 'wall' }) as WallNode[]).filter(
        (w) => Math.abs(w.start[1] - 4.0) < 1e-2 && Math.abs(w.end[1] - 4.0) < 1e-2,
      )
      expect(wallsAtZ4).toHaveLength(1)
      const totalLen = wallsAtZ4.reduce(
        (sum, w) => sum + Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]),
        0,
      )
      expect(totalLen).toBeCloseTo(4.8, 3)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // Neighbor still declaring open_sides keeps shared edge open when the other room updates without open_sides
      getText(
        await handleUpdateRoom(operations, {
          name: 'Hành lang sau 2',
          bss: {
            width: 1.0,
            depth: 3.0,
            north_of: 'Sảnh thang',
            align: 'east',
            open_sides: ['south'],
          },
        }),
      )
      expect(operations.findNodes({ type: 'separator' })).toHaveLength(1)
      getText(
        await handleUpdateRoom(operations, {
          name: 'Sảnh thang',
          bss: { width: 'full', depth: 3.0, from: 'lot south edge', gap: 3.0 },
        }),
      )
      expect(operations.findNodes({ type: 'separator' })).toHaveLength(1)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('rejects forbidden direction words and invalid open_sides values, and omits empty open_sides', async () => {
      await handleCreateProject(operations, {
        name: 'Validate Open Sides',
        lot: { width: 5, depth: 20 },
      })

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'Hall',
            bss: { width: 2, depth: 2, from: 'lot south edge', open_sides: ['left'] },
          }),
        ).code,
      ).toBe('invalid_direction')

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'Hall',
            bss: { width: 2, depth: 2, from: 'lot south edge', open_sides: ['front'] },
          }),
        ).code,
      ).toBe('invalid_direction')

      expect(
        parseError(
          await handleCreateRoom(operations, {
            name: 'Hall',
            bss: {
              width: 2,
              depth: 2,
              from: 'lot south edge',
              open_sides: 'south' as unknown as string[],
            },
          }),
        ).code,
      ).toBe('invalid_placement')

      const okText = getText(
        await handleCreateRoom(operations, {
          name: 'Hall',
          bss: { width: 2, depth: 2, from: 'lot south edge', open_sides: [] },
        }),
      )
      expect(okText).not.toContain('open_sides')
      expect(getRoom(operations, 'Hall').metadata?.bss).not.toHaveProperty('open_sides')
    })

    it('open_sides on L-shaped room does not cut into nested child walls, and open_to opens only shared boundary', async () => {
      await handleCreateProject(operations, {
        name: 'L-Shape Open House',
        lot: { width: 6, depth: 12 },
      })

      // Living & Kitchen: 5.8 x 5.0 m (x [-2.9..2.9], z [0.9..5.9])
      await handleCreateRoom(operations, {
        name: 'Living & Kitchen',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 0.1 },
      })
      // Nested WC in north-east corner of Living & Kitchen: 1.8 x 2.0 m (x [1.1..2.9], z [0.9..2.9])
      await handleCreateRoom(operations, {
        name: 'WC',
        bss: { in: 'Living & Kitchen', width: 1.8, depth: 2.0, align: 'north-east' },
      })
      // Dining north of Living & Kitchen: 4.0 x 3.0 m (x [-2.9..1.1], z [-2.1..0.9])
      await handleCreateRoom(operations, {
        name: 'Dining',
        bss: { width: 4.0, depth: 3.0, north_of: 'Living & Kitchen', align: 'west' },
      })

      // Set open_sides: ["north"] on L-shaped Living & Kitchen -> opens only x [-2.9..1.1] at z=0.9, NOT WC north wall or WC south partition
      const opened = getText(
        await handleUpdateRoom(operations, {
          name: 'Living & Kitchen',
          bss: {
            width: 'full',
            depth: 5.0,
            from: 'lot south edge',
            gap: 0.1,
            open_sides: ['north'],
          },
        }),
      )
      expect(opened).toContain('0 new warnings.')

      const seps = operations.findNodes({ type: 'separator' }) as SeparatorNode[]
      expect(seps).toHaveLength(1)
      expect(Math.min(seps[0]!.start[0], seps[0]!.end[0])).toBeCloseTo(-2.9, 3)
      expect(Math.max(seps[0]!.start[0], seps[0]!.end[0])).toBeCloseTo(1.1, 3)
      expect(seps[0]!.start[1]).toBeCloseTo(0.9, 3)

      // WC's south wall at z=2.9 and east/north walls remain intact physical walls
      const walls = operations.findNodes({ type: 'wall' }) as WallNode[]
      const wcSouthWall = walls.find(
        (w) =>
          Math.abs(w.start[1] - 2.9) < 0.02 &&
          Math.abs(w.end[1] - 2.9) < 0.02 &&
          Math.min(w.start[0], w.end[0]) <= 1.15 &&
          Math.max(w.start[0], w.end[0]) >= 2.85,
      )
      expect(wcSouthWall).toBeDefined()

      // Test open_to: create two adjacent rooms where Hall opens ONLY to Back Hall 2
      await handleCreateProject(operations, {
        name: 'Open To House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Main Hall',
        bss: {
          width: 'full',
          depth: 3.0,
          from: 'lot south edge',
          gap: 3.0,
          open_to: ['Back Hall 2'],
        },
      })
      await handleCreateRoom(operations, {
        name: 'Bedroom A',
        bss: { width: 3.8, depth: 3.0, north_of: 'Main Hall', align: 'west' },
      })
      // Create Back Hall 2 AFTER Main Hall without repeating open_sides -> shared segment opens cleanly
      await handleCreateRoom(operations, {
        name: 'Back Hall 2',
        bss: { width: 1.0, depth: 3.0, north_of: 'Main Hall', align: 'east' },
      })

      const openToSeps = operations.findNodes({ type: 'separator' }) as SeparatorNode[]
      expect(openToSeps).toHaveLength(1)
      expect(Math.min(openToSeps[0]!.start[0], openToSeps[0]!.end[0])).toBeCloseTo(1.4, 3)
      expect(Math.max(openToSeps[0]!.start[0], openToSeps[0]!.end[0])).toBeCloseTo(2.4, 3)
      expect(openToSeps[0]!.start[1]).toBeCloseTo(4.0, 3)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })
  })

  describe('nested rooms (in) and cascading BSS updates', () => {
    it('nests corner room (L-shape parent) and center room (holed parent), computes true area, and validates constraints', async () => {
      await handleCreateProject(operations, {
        name: 'TopDown House',
        lot: { width: 6, depth: 12 },
      })

      // Living & Kitchen: 5.8 x 6.0 m (34.8 m²)
      await handleCreateRoom(operations, {
        name: 'Living & Kitchen',
        bss: { width: 'full', depth: 6.0, from: 'lot south edge' },
      })

      // Center-nested Elevator Shaft: 1.6 x 1.6 m (2.56 m²) -> creates hole in Living & Kitchen
      const shaftRes = getText(
        await handleCreateRoom(operations, {
          name: 'Elevator Shaft',
          bss: { in: 'Living & Kitchen', width: 1.6, depth: 1.6, align: 'center' },
        }),
      )
      expect(shaftRes).toContain('Created "Elevator Shaft" on floor 0: 1.6 x 1.6 m (2.56 m²).')
      expect(shaftRes).toContain('0 new warnings.')

      const livingAfterHole = getRoom(operations, 'Living & Kitchen')
      expect(livingAfterHole.holes.length).toBe(1)

      // Upper floor Master Bedroom (5.8 x 5.0 = 29.0 m²) + corner Master WC (1.6 x 2.4 = 3.84 m², with gap 0.0)
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Master Bedroom',
        floor: 1,
        bss: { width: 'full', depth: 5.0, from: 'lot north edge' },
      })
      const wcRes = getText(
        await handleCreateRoom(operations, {
          name: 'Master WC',
          floor: 1,
          bss: { in: 'Master Bedroom', width: 1.6, depth: 2.4, align: 'north-east' },
        }),
      )
      expect(wcRes).toContain('Created "Master WC" on floor 1: 1.6 x 2.4 m (3.84 m²).')
      expect(wcRes).toContain('0 new warnings.')

      const masterAfterCorner = getRoom(operations, 'Master Bedroom')
      expect(masterAfterCorner.polygon.length).toBeGreaterThan(4)

      // list_rooms reports true remaining areas (minus nested child areas)
      const listed = getText(await handleListRooms(operations))
      expect(listed).toContain('"Living & Kitchen": 5.8 x 6.0 m (32.24 m²)')
      expect(listed).toContain('"Master Bedroom": 5.8 x 5.0 m (25.16 m²)')

      // Child room with width: "full" and gap inside parent
      const closetRes = getText(
        await handleCreateRoom(operations, {
          name: 'Closet',
          floor: 1,
          bss: { in: 'Master Bedroom', width: 'full', depth: 1.0, align: 'south-west', gap: 0.2 },
        }),
      )
      expect(closetRes).toContain('Created "Closet" on floor 1: 5.6 x 1.0 m (5.6 m²).')

      // Rejects child exceeding parent bounds (invalid_size) with child room name
      const tooBig = parseError(
        await handleCreateRoom(operations, {
          name: 'Too Big',
          floor: 1,
          bss: { in: 'Master Bedroom', width: 6.5, depth: 2.0, align: 'north-west' },
        }),
      )
      expect(tooBig.code).toBe('invalid_size')
      expect(tooBig.message).toContain('"Too Big" (6.5 x 2.0 m) exceeds "Master Bedroom" bounds')

      // Rejects outdoor: true inside an indoor room (invalid_placement)
      const outdoorInside = parseError(
        await handleCreateRoom(operations, {
          name: 'Bad Patio',
          floor: 1,
          bss: { in: 'Master Bedroom', width: 2.0, depth: 2.0, outdoor: true },
        }),
      )
      expect(outdoorInside.code).toBe('invalid_placement')

      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('cascades update_room move/resize to nested rooms, doors, and items, and rolls back atomically on invalid shrink', async () => {
      await handleCreateProject(operations, {
        name: 'Cascade House',
        lot: { width: 8, depth: 14 },
      })

      // Master Bedroom: 5.0 x 5.0 m at x [0.1..5.1] from W, z [2.0..7.0] from S
      await handleCreateRoom(operations, {
        name: 'Master Bedroom',
        bss: { width: 5.0, depth: 5.0, at: { x: 0.5, z: 2.0 } },
      })
      // Nested Master WC in north-east corner: 1.6 x 2.2 m
      await handleCreateRoom(operations, {
        name: 'Master WC',
        bss: { in: 'Master Bedroom', width: 1.6, depth: 2.2, align: 'north-east' },
      })
      // Door on Master Bedroom / south
      await handleCreateOpening(operations, {
        kind: 'door',
        bss: { on: 'Master Bedroom / south', width: 0.9, align: 'center' },
      })
      // Bed against Master Bedroom / west wall
      getText(
        await handleCreateItem(operations, {
          asset: 'single-bed',
          floor: 0,
          bss: { against: 'Master Bedroom / west wall', align: 'center' },
        }),
      )

      const wcBefore = boundsOf(getRoom(operations, 'Master WC'))

      // Move & resize Master Bedroom: 5.0x5.0 -> 6.0x5.5 shifted east by 1.0 m
      const updatedText = getText(
        await handleUpdateRoom(operations, {
          name: 'Master Bedroom',
          bss: { width: 6.0, depth: 5.5, at: { x: 1.5, z: 2.0 } },
        }),
      )
      expect(updatedText).toContain('Updated "Master Bedroom" on floor 0: 6.0 x 5.5 m')
      expect(updatedText).toContain(
        'Cascaded updates: 1 nested room ("Master WC"), 1 door, 1 item.',
      )
      expect(updatedText).toContain('0 new warnings.')

      const masterAfter = boundsOf(getRoom(operations, 'Master Bedroom'))
      const wcAfter = boundsOf(getRoom(operations, 'Master WC'))
      expect(masterAfter.maxX - masterAfter.minX).toBeCloseTo(6.0, 3)
      expect(masterAfter.maxZ - masterAfter.minZ).toBeCloseTo(5.5, 3)
      // Master WC stayed anchored at Master Bedroom's north-east corner
      expect(wcAfter.maxX).toBeCloseTo(masterAfter.maxX, 3)
      expect(wcAfter.minZ).toBeCloseTo(masterAfter.minZ, 3)
      expect(wcAfter.maxX).toBeGreaterThan(wcBefore.maxX + 1.5)

      // Door and Bed remain cleanly attached with 0 warnings
      const openingsText = getText(await handleListOpenings(operations, {}))
      expect(openingsText).toContain('Master Bedroom / south door 1')
      const itemsText = getText(await handleListItems(operations, {}))
      expect(itemsText).toContain('"against":"Master Bedroom / west wall"')
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // Shrink Master Bedroom so Master WC (1.6 x 2.2) no longer fits -> invalid_size & atomic rollback
      const failShrink = parseError(
        await handleUpdateRoom(operations, {
          name: 'Master Bedroom',
          bss: { width: 1.2, depth: 5.5, at: { x: 1.5, z: 2.0 } },
        }),
      )
      expect(failShrink.code).toBe('invalid_size')
      expect(failShrink.message).toContain(
        '"Master WC" (1.6 x 2.2 m) exceeds "Master Bedroom" bounds',
      )

      // All original geometry is intact after rollback
      const masterRollback = boundsOf(getRoom(operations, 'Master Bedroom'))
      expect(masterRollback.maxX - masterRollback.minX).toBeCloseTo(6.0, 3)
      expect(boundsOf(getRoom(operations, 'Master WC'))).toEqual(wcAfter)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('preserves declarative BSS and updates 2-level nested full-width sliced rooms cleanly', async () => {
      await handleCreateProject(operations, {
        name: 'Two-Level Nested House',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {})

      // Floor 1 Hall (11.0 m deep) + 2 full-width nested bedrooms + 2 nested WCs
      await handleCreateRoom(operations, {
        name: 'Front Balcony',
        floor: 1,
        bss: { width: 'full', depth: 2.0, from: 'lot south edge', outdoor: true },
      })
      await handleCreateRoom(operations, {
        name: 'Floor 1 Hall',
        floor: 1,
        bss: { width: 'full', depth: 11.0, north_of: 'Front Balcony' },
      })
      await handleCreateRoom(operations, {
        name: 'Master Bedroom',
        floor: 1,
        bss: { in: 'Floor 1 Hall', width: 'full', depth: 5.0, align: 'south' },
      })
      await handleCreateRoom(operations, {
        name: 'Master WC',
        floor: 1,
        bss: { in: 'Master Bedroom', width: 1.6, depth: 2.2, align: 'north-east' },
      })
      await handleCreateRoom(operations, {
        name: 'Back Bedroom',
        floor: 1,
        bss: { in: 'Floor 1 Hall', width: 'full', depth: 3.6, align: 'north' },
      })
      await handleCreateRoom(operations, {
        name: 'Back WC',
        floor: 1,
        bss: { in: 'Back Bedroom', width: 1.6, depth: 2.0, align: 'south-east' },
      })

      // check_design must report 0 warnings (no ancestor-descendant room_overlap false positive)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // list_rooms must preserve declarative north_of / in BSS (no false drift to `at`)
      const listedBefore = getText(await handleListRooms(operations, { floor: 1 }))
      expect(listedBefore).toContain('"north_of":"Front Balcony"')
      expect(listedBefore).toContain('"in":"Floor 1 Hall"')
      expect(listedBefore).toContain('"in":"Master Bedroom"')
      expect(listedBefore).toContain('"in":"Back Bedroom"')
      expect(listedBefore).not.toContain('"at":')

      // Resize Master Bedroom from 5.0 -> 5.4 inside Floor 1 Hall
      const updated = getText(
        await handleUpdateRoom(operations, {
          name: 'Master Bedroom',
          bss: { in: 'Floor 1 Hall', width: 'full', depth: 5.4, align: 'south' },
        }),
      )
      expect(updated).toContain('Updated "Master Bedroom" on floor 1: 4.8 x 5.4 m')
      expect(updated).toContain('0 new warnings.')

      const hallBounds = boundsOf(getRoom(operations, 'Floor 1 Hall'))
      const masterBounds = boundsOf(getRoom(operations, 'Master Bedroom'))
      const backBounds = boundsOf(getRoom(operations, 'Back Bedroom'))
      const masterWcBounds = boundsOf(getRoom(operations, 'Master WC'))
      const backWcBounds = boundsOf(getRoom(operations, 'Back WC'))
      expect(masterBounds.maxZ - masterBounds.minZ).toBeCloseTo(5.4, 2)
      expect(hallBounds.maxZ - hallBounds.minZ).toBeCloseTo(2.0, 2)
      expect(backBounds.maxZ - backBounds.minZ).toBeCloseTo(3.6, 2)
      expect(masterWcBounds.maxX).toBeCloseTo(masterBounds.maxX, 2)
      expect(backWcBounds.maxX).toBeCloseTo(backBounds.maxX, 2)

      // list_rooms still preserves declarative BSS and check_design still passes with 0 warnings
      const listedAfter = getText(await handleListRooms(operations, { floor: 1 }))
      expect(listedAfter).toContain('"north_of":"Front Balcony"')
      expect(listedAfter).toContain('"in":"Floor 1 Hall"')
      expect(listedAfter).not.toContain('"at":')
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // Oversized Master Bedroom overlapping sibling Back Bedroom is rejected cleanly without losing rooms
      const overlapErr = parseError(
        await handleUpdateRoom(operations, {
          name: 'Master Bedroom',
          bss: { in: 'Floor 1 Hall', width: 'full', depth: 8.0, align: 'south' },
        }),
      )
      expect(overlapErr.code).toBe('invalid_placement')
      expect(overlapErr.message).toContain('overlaps sibling room')
      expect(boundsOf(getRoom(operations, 'Master Bedroom'))).toEqual(masterBounds)
      expect(boundsOf(getRoom(operations, 'Back Bedroom'))).toEqual(backBounds)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })
  })

  describe('MCP protocol integration', () => {
    it('registers all 4 room tools cleanly without leaking Pascal terminology', async () => {
      const isolatedBridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('rooms-e2e') })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const roomTools = listed.tools.filter((t) =>
          ['create_room', 'update_room', 'remove_room', 'list_rooms'].includes(t.name),
        )
        expect(roomTools).toHaveLength(4)
        for (const tool of roomTools) {
          assertNoInternalTerminology(JSON.stringify(tool))
        }

        await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E Rooms', lot: { width: 5, depth: 20 } },
        })
        const created = await client.callTool({
          name: 'create_room',
          arguments: {
            name: 'Living Room',
            bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
          },
        })
        expect(created.isError).toBeFalsy()
        const createdText = (created.content as Array<{ text: string }>)[0]!.text
        assertNoInternalTerminology(createdText)
      } finally {
        await client.close()
        await server.close()
      }
    })

    it('applies 0.15 m default slab thickness on ground and upper floors', async () => {
      await handleCreateProject(operations, { name: 'Slab Test', lot: { width: 5, depth: 15 } })
      await handleAddFloor(operations, { height: 3.3 })
      await handleCreateRoom(operations, {
        name: 'Ground Room',
        floor: 0,
        bss: { width: 'full', depth: 6, from: 'lot south edge' },
      })
      await handleCreateRoom(operations, {
        name: 'Upper Room',
        floor: 1,
        bss: { width: 'full', depth: 6, above: 'Ground Room' },
      })
      const slabs = operations.findNodes({ type: 'slab' }) as Array<{ thickness?: number }>
      expect(slabs.length).toBeGreaterThanOrEqual(2)
      for (const slab of slabs) {
        expect(slab.thickness).toBeCloseTo(0.15, 5)
      }
    })
  })
})
