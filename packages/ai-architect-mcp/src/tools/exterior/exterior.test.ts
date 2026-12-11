// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import {
  type CeilingNode,
  type DoorNode,
  type FenceGateNode,
  type FenceNode,
  isRailingWall,
  type LevelNode,
  type RoofNode,
  type RoofSegmentNode,
  type StairNode,
  type WallNode,
  type WindowNode,
  type ZoneNode,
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
import { handleCreateLightWell, handleCreateStair, handleUpdateLightWell } from '../cross-floor'
import { handleAddFloor, handleListFloors, handleRemoveFloor } from '../floors'
import { handleCreateOpening } from '../openings'
import { handleCreateProject } from '../project-lot'
import { checkDesignGeometry } from '../read-check/geometry-check'
import { handleCreateRoom, handleUpdateRoom } from '../rooms'
import {
  handleCreateFence,
  handleCreateRoof,
  handleListFences,
  handleListRoofs,
  handleRemoveFence,
  handleRemoveRoof,
  handleSearchMaterials,
  handleSetMaterial,
  handleUpdateFence,
  handleUpdateRoof,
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
      throw new Error('storage_down')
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
    return `2026-12-09T10:00:${String(this.clockTick).padStart(2, '0')}.000Z`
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
  expect(text).not.toMatch(
    /\b(level|site|bldg|zone|wall(?!_height\b)|door|win|slab|ceil|item|stair|fop|sep|roof|rseg|fence|fence-gate|mat)_[A-Za-z0-9_-]+\b/,
  )
}

describe('Exterior & Style MCP tools (Group 7)', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('exterior-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('Roofs & Pascal roof container isolation', () => {
    it('creates a roof covering the topmost floor, hides Pascal technical roof container from Group 2, and cleans up on remove_roof', async () => {
      expect(parseError(await handleCreateRoof(operations, {})).code).toBe('no_active_project')

      await handleCreateProject(operations, { name: 'Roof House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })
      await handleAddFloor(operations, { kind: 'standard' })
      await handleCreateRoom(operations, {
        name: 'Bedroom 1',
        floor: 1,
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })

      const createdText = getText(
        await handleCreateRoof(operations, {
          type: 'gable',
          bss: { cover: 'floor', pitch: 30, overhang: 0.6, ridge: 'east-west' },
        }),
      )
      assertNoInternalTerminology(createdText)
      expect(createdText).toContain('Created roof "Roof 1" (gable, standard) over floor 1')
      expect(createdText).toContain(
        'BSS: {"cover":"floor","pitch":30,"overhang":0.6,"ridge":"east-west"}',
      )

      // Pascal created a technical level with metadata.role === 'roof'
      const allLevels = operations.findNodes({ type: 'level' }) as LevelNode[]
      const pascalRoofContainer = allLevels.find(
        (l) => l.metadata?.role === 'roof' && l.metadata?.aiArchitectRole !== 'roof',
      )
      expect(pascalRoofContainer).toBeDefined()

      // list_floors MUST hide Pascal's technical roof container level
      const floorsList = getText(await handleListFloors(operations))
      expect(floorsList).toContain('2 floors in "Roof House":')
      expect(floorsList).not.toContain('roof floor')
      expect(floorsList).not.toContain('- roof')

      // add_floor and remove_floor keep the technical container at the very top
      getText(await handleAddFloor(operations, { kind: 'standard' }))
      const floorsAfterAdd = getText(await handleListFloors(operations))
      expect(floorsAfterAdd).toContain('3 floors in "Roof House":')
      const containerAfterAdd = operations.getNode(pascalRoofContainer!.id) as LevelNode
      expect(containerAfterAdd.level).toBe(3)

      // Adding a user-facing roof terrace floor places it at level 3 and shifts technical container to 4
      getText(await handleAddFloor(operations, { kind: 'roof' }))
      const containerAfterTerrace = operations.getNode(pascalRoofContainer!.id) as LevelNode
      expect(containerAfterTerrace.level).toBe(4)

      getText(await handleRemoveFloor(operations, { floor: 'roof' }))
      getText(await handleRemoveFloor(operations, { floor: 2 }))
      const containerAfterRemove = operations.getNode(pascalRoofContainer!.id) as LevelNode
      expect(containerAfterRemove.level).toBe(2)

      // Verify slope overhang conversion: plan 0.6 / cos(30 deg)
      const seg = operations.findNodes({ type: 'roof-segment' })[0] as RoofSegmentNode
      expect(seg.overhang).toBeCloseTo(0.6 / Math.cos((30 * Math.PI) / 180), 4)

      // remove_roof deletes RoofNode AND empty technical roof container level
      const removedText = getText(await handleRemoveRoof(operations, { name: 'roof 1' }))
      expect(removedText).toContain('Removed roof "Roof 1" from over floor 1.')
      expect(operations.findNodes({ type: 'roof' })).toHaveLength(0)
      expect(operations.getNode(pascalRoofContainer!.id)).toBeNull()
    })

    it('creates cover: "floor" with overhang: 0 clamped inside lotBounds with 0 roof_outside_lot warnings', async () => {
      await handleCreateProject(operations, {
        name: 'Zero Overhang Roof',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Full Hall',
        bss: { width: 'full', depth: 'full', from: 'lot south edge' },
      })

      const flatText = getText(
        await handleCreateRoof(operations, {
          name: 'Flat Roof',
          type: 'flat',
          bss: { cover: 'floor', overhang: 0 },
        }),
      )
      expect(flatText).toContain('0 new warnings.')

      const gableUpdated = getText(
        await handleUpdateRoof(operations, {
          name: 'Flat Roof',
          type: 'gable',
          bss: { cover: 'floor', pitch: 30, overhang: 0, ridge: 'north-south' },
        }),
      )
      expect(gableUpdated).toContain('0 new warnings.')
    })

    it('supports over room, over glazed light well, custom rect, north-south ridge, update_roof (preserving materials), and list_roofs drift reconciliation', async () => {
      await handleCreateProject(operations, { name: 'Terrace House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Ground Hall',
        bss: { width: 'full', depth: 6, from: 'lot south edge', gap: 2 },
      })
      await handleAddFloor(operations, { kind: 'roof' })
      await handleCreateRoom(operations, {
        name: 'Phòng thờ',
        floor: 'roof',
        bss: { width: 'full', depth: 4, from: 'lot north edge', gap: 2 },
      })
      await handleCreateLightWell(operations, {
        name: 'Light Well 1',
        floor: 'roof',
        bss: { width: 1.5, depth: 2.0, south_of: 'Phòng thờ', align: 'center' },
      })

      // Roof 1: flat over Phòng thờ
      const r1Text = getText(
        await handleCreateRoof(operations, {
          floor: 'roof',
          type: 'flat',
          bss: { over: 'Phòng thờ' },
        }),
      )
      expect(r1Text).toContain('over roof floor')
      expect(r1Text).toContain('over "Phòng thờ"')

      // Skylight Canopy: glazed shed over Light Well 1 with north-south ridge
      const r2Text = getText(
        await handleCreateRoof(operations, {
          name: 'Skylight Canopy',
          floor: 'roof',
          type: 'shed',
          system: 'glazed',
          bss: { over: 'Light Well 1', pitch: 15, overhang: 0.3, ridge: 'north-south' },
        }),
      )
      expect(r2Text).toContain('Created roof "Skylight Canopy" (shed, glazed) over roof floor')

      const skylightNode = operations
        .findNodes({ type: 'roof' })
        .find((r) => r.name === 'Skylight Canopy') as RoofNode
      expect(Math.abs(skylightNode.rotation - Math.PI / 2)).toBeLessThan(1e-4)

      // Porch roof on floor 0 (lives on the visible floor above -> roof floor!)
      const porchText = getText(
        await handleCreateRoof(operations, {
          name: 'Porch Canopy',
          floor: 0,
          type: 'shed',
          bss: { from: 'lot south edge', width: 'full', depth: 2.0, overhang: 0.4 },
        }),
      )
      expect(porchText).toContain('Created roof "Porch Canopy" (shed, standard) over floor 0')

      // Paint Roof 1 then update_roof to gable and verify material is preserved
      getText(
        await handleSetMaterial(operations, {
          targets: ['Roof 1'],
          part: 'top',
          material: 'roof-claytiles',
        }),
      )
      const updatedR1 = getText(
        await handleUpdateRoof(operations, {
          name: 'Roof 1',
          new_name: 'Altar Roof',
          type: 'gable',
          bss: { over: 'Phòng thờ', pitch: 25, overhang: 0.5, ridge: 'east-west' },
        }),
      )
      expect(updatedR1).toContain('Updated roof "Roof 1" -> "Altar Roof" (gable, standard)')
      const updatedNode = operations
        .findNodes({ type: 'roof' })
        .find((r) => r.name === 'Altar Roof') as RoofNode
      expect(updatedNode.topMaterialPreset).toBe('library:roof-claytiles')

      // Simulate 3D manual drag on Porch Canopy -> list_roofs falls back to `at`
      const porchNode = operations
        .findNodes({ type: 'roof' })
        .find((r) => r.name === 'Porch Canopy') as RoofNode
      operations.updateNode(porchNode.id, {
        position: [porchNode.position[0] + 1.0, porchNode.position[1], porchNode.position[2]],
      })
      const listed = getText(await handleListRoofs(operations))
      assertNoInternalTerminology(listed)
      expect(listed).toContain('3 roofs in "Terrace House":')
      expect(listed).toContain('"Altar Roof" (gable, standard) over roof floor')
      expect(listed).toContain('"Skylight Canopy" (shed, glazed) over roof floor')
      expect(listed).toContain('"Porch Canopy" (shed, standard) over floor 0')
      expect(listed).toContain('"at":')
    })

    it('rejects invalid roof inputs cleanly without Pascal IDs', async () => {
      await handleCreateProject(operations, { name: 'Roof Errors', lot: { width: 5, depth: 20 } })

      // cover: "floor" on empty floor
      expect(parseError(await handleCreateRoof(operations, { bss: { cover: 'floor' } })).code).toBe(
        'invalid_placement',
      )

      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge' },
      })

      expect(
        parseError(await handleCreateRoof(operations, { type: 'flat', system: 'glazed' })).code,
      ).toBe('invalid_parameter')

      expect(parseError(await handleCreateRoof(operations, { bss: { type: 'gable' } })).code).toBe(
        'invalid_parameter',
      )

      expect(
        parseError(await handleCreateRoof(operations, { bss: { material: 'roof-tile-red' } })).code,
      ).toBe('invalid_parameter')

      expect(parseError(await handleCreateRoof(operations, { bss: { pitch: 75 } })).code).toBe(
        'invalid_parameter',
      )

      expect(parseError(await handleCreateRoof(operations, { bss: { overhang: 2.5 } })).code).toBe(
        'invalid_parameter',
      )

      expect(
        parseError(
          await handleCreateRoof(operations, {
            type: 'gable',
            bss: { left_of: 'Living Room', width: 2, depth: 2 },
          }),
        ).code,
      ).toBe('invalid_direction')

      expect(
        parseError(await handleCreateRoof(operations, { bss: { over: 'Livng Room' } })).code,
      ).toBe('unknown_name')

      expect(parseError(await handleCreateRoof(operations, { name: 'Living Room' })).code).toBe(
        'duplicate_name',
      )

      // Per-side overhang validation
      expect(parseError(await handleCreateRoof(operations, { bss: { overhang: {} } })).code).toBe(
        'invalid_parameter',
      )
      expect(
        parseError(await handleCreateRoof(operations, { bss: { overhang: { left: 0.5 } } })).code,
      ).toBe('invalid_direction')
      expect(
        parseError(await handleCreateRoof(operations, { bss: { overhang: { north: 2.5 } } })).code,
      ).toBe('invalid_parameter')
    })

    it('supports per-side overhang for flat and sloped townhouse roofs with 0 east/west warnings', async () => {
      await handleCreateProject(operations, { name: 'Townhouse', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Main Hall',
        bss: { width: 'full', depth: 12, from: 'lot south edge', gap: 4 },
      })

      // Flat roof: overhang north/south 0.5m, east/west omitted (defaults to 0)
      const flatText = getText(
        await handleCreateRoof(operations, {
          name: 'Flat Townhouse Roof',
          type: 'flat',
          bss: { cover: 'floor', overhang: { north: 0.5, south: 0.5 } },
        }),
      )
      assertNoInternalTerminology(flatText)
      expect(flatText).toContain('overhang N 0.5 / S 0.5 / E 0.0 / W 0.0 m')
      expect(flatText).toContain('"overhang":{"north":0.5,"south":0.5,"east":0,"west":0}')

      // Zero roof_outside_lot warnings (east/west flush inside lot, north/south have 4m yard)
      const warnings = checkDesignGeometry(operations).filter((w) => w.code === 'roof_outside_lot')
      expect(warnings).toHaveLength(0)

      // list_roofs reconciles and preserves per-side overhang
      const listText = getText(await handleListRoofs(operations))
      expect(listText).toContain('overhang N 0.5 / S 0.5 / E 0.0 / W 0.0 m')
      expect(listText).toContain('"overhang":{"north":0.5,"south":0.5,"east":0,"west":0}')

      // Gable roof with east/west = 0, north = 0.6, south = 0 (single-facade townhouse)
      const gableText = getText(
        await handleUpdateRoof(operations, {
          name: 'Flat Townhouse Roof',
          type: 'gable',
          bss: { cover: 'floor', pitch: 30, overhang: { north: 0.6 }, ridge: 'east-west' },
        }),
      )
      expect(gableText).toContain('overhang N 0.6 / S 0.0 / E 0.0 / W 0.0 m')
      const gableWarnings = checkDesignGeometry(operations).filter(
        (w) => w.code === 'roof_outside_lot',
      )
      expect(gableWarnings).toHaveLength(0)

      // Uniform object collapses to single number
      const uniformText = getText(
        await handleUpdateRoof(operations, {
          name: 'Flat Townhouse Roof',
          type: 'flat',
          bss: { cover: 'floor', overhang: { north: 0, south: 0, east: 0, west: 0 } },
        }),
      )
      expect(uniformText).toContain('"overhang":0')
    })
  })

  describe('Fences & Railings', () => {
    it('creates FenceNode with FenceGateNode on floor 0 and glass/metal railing WallNode on upper/roof floors', async () => {
      await handleCreateProject(operations, { name: 'Fence House', lot: { width: 5, depth: 20 } })
      await handleAddFloor(operations, { kind: 'standard' })
      await handleCreateRoom(operations, {
        name: 'Balcony 1',
        floor: 1,
        bss: { width: 'full', depth: 2.0, from: 'lot south edge', outdoor: true },
      })

      // Front fence on lot south edge with double gate
      const frontText = getText(
        await handleCreateFence(operations, {
          name: 'Front Fence',
          floor: 0,
          style: 'slat',
          bss: {
            on: 'lot south edge',
            height: 2.2,
            gate: { width: 3.2, leaf: 'double', align: 'west' },
          },
        }),
      )
      assertNoInternalTerminology(frontText)
      expect(frontText).toContain(
        'Created fence "Front Fence" (slat, base: grounded) on floor 0: length 5.0 m, height 2.2 m, on lot south edge, with double gate (3.2 m).',
      )

      const fenceNodes = operations.findNodes({ type: 'fence' }) as FenceNode[]
      expect(fenceNodes).toHaveLength(1)
      const gateNodes = operations.findNodes({ type: 'fence-gate' }) as FenceGateNode[]
      expect(gateNodes).toHaveLength(1)
      expect(gateNodes[0]!.parentId).toBe(fenceNodes[0]!.id)
      expect(gateNodes[0]!.width).toBe(3.2)
      expect(gateNodes[0]!.leafType).toBe('double')
      expect(gateNodes[0]!.center).toBeCloseTo(1.8, 4)

      // Balcony railing on floor 1 (defaults: style = glass, height = 1.1)
      const railText = getText(
        await handleCreateFence(operations, {
          name: 'Balcony Railing',
          floor: 1,
          bss: { on: 'Balcony 1 / south' },
        }),
      )
      expect(railText).toContain(
        'Created fence "Balcony Railing" (glass) on floor 1: length 4.8 m, height 1.1 m, on Balcony 1 / south.',
      )
      expect(railText).toContain('Defaults used:')

      const railingWalls = (operations.findNodes({ type: 'wall' }) as WallNode[]).filter(
        isRailingWall,
      )
      expect(railingWalls).toHaveLength(1)
      expect(railingWalls[0]!.railing?.style).toBe('glass')
      expect(railingWalls[0]!.metadata?.aiArchitectKind).toBe('fence')

      // Custom from_point / to_point
      const sideText = getText(
        await handleCreateFence(operations, {
          floor: 0,
          style: 'privacy',
          base: 'raised',
          bss: {
            from_point: { x: 0, z: 0 },
            to_point: { x: 0, z: 4.0 },
            height: 1.8,
          },
        }),
      )
      expect(sideText).toContain(
        'Created fence "Fence 1" (privacy, base: raised) on floor 0: length 4.0 m',
      )

      // list_fences with and without floor filter
      const listAll = getText(await handleListFences(operations))
      expect(listAll).toContain('3 fences in "Fence House":')
      const listFloor1 = getText(await handleListFences(operations, { floor: 1 }))
      expect(listFloor1).toContain('1 fence in "Fence House":')
      expect(listFloor1).toContain('"Balcony Railing" (glass)')
    })

    it('updates (including switching FenceNode <-> railing WallNode) and removes fences cleanly', async () => {
      await handleCreateProject(operations, { name: 'Switch House', lot: { width: 5, depth: 20 } })
      await handleCreateFence(operations, {
        name: 'Guard 1',
        floor: 0,
        style: 'slat',
        bss: { on: 'lot south edge', length: 3.0, align: 'west', height: 1.5 },
      })

      // Paint frame before switching style
      getText(
        await handleSetMaterial(operations, {
          targets: ['Guard 1'],
          part: 'frame',
          material: 'metal-steel',
        }),
      )

      // Switch FenceNode -> metal railing WallNode in 1 history step
      const switched = getText(
        await handleUpdateFence(operations, {
          name: 'Guard 1',
          new_name: 'Metal Guard',
          style: 'metal',
          bss: { on: 'lot south edge', length: 4.0, align: 'center', height: 1.2 },
        }),
      )
      expect(switched).toContain(
        'Updated fence "Guard 1" -> "Metal Guard" (metal) on floor 0: length 4.0 m',
      )
      expect(operations.findNodes({ type: 'fence' })).toHaveLength(0)
      const railing = (operations.findNodes({ type: 'wall' }) as WallNode[]).find(isRailingWall)!
      expect(railing.name).toBe('Metal Guard')
      expect(railing.slots?.['railing-frame']).toBe('library:metal-steel')

      // Switch back to FenceNode
      const switchedBack = getText(
        await handleUpdateFence(operations, {
          name: 'Metal Guard',
          style: 'picket',
          base: 'floating',
        }),
      )
      expect(switchedBack).toContain('(picket, base: floating)')
      const fenceBack = operations.findNodes({ type: 'fence' })[0] as FenceNode
      expect(fenceBack.slots?.posts).toBe('library:metal-steel')

      const removed = getText(await handleRemoveFence(operations, { name: 'Metal Guard' }))
      expect(removed).toContain('Removed fence "Metal Guard" from floor 0.')
      expect(operations.findNodes({ type: 'fence' })).toHaveLength(0)
    })

    it('creates solid masonry boundary wall (style: "wall"), paints both faces, and triggers 0 open_wall warnings', async () => {
      await handleCreateProject(operations, { name: 'Yard Walls', lot: { width: 5, depth: 14 } })
      await handleCreateRoom(operations, {
        name: 'Front Yard',
        floor: 0,
        bss: { width: 'full', depth: 2.5, from: 'lot south edge', outdoor: true },
      })

      const created = getText(
        await handleCreateFence(operations, {
          name: 'West Yard Wall',
          floor: 0,
          style: 'wall',
          bss: { on: 'Front Yard / west', height: 2.4 },
        }),
      )
      expect(created).toContain('Created fence "West Yard Wall" (wall) on floor 0')
      expect(created).toContain('height 2.4 m')
      expect(created).toContain('0 new warnings')

      const solidWall = (operations.findNodes({ type: 'wall' }) as WallNode[]).find(
        (w) => w.name === 'West Yard Wall',
      )!
      expect(solidWall).toBeDefined()
      expect(isRailingWall(solidWall)).toBe(false)
      expect(solidWall.metadata?.aiArchitectKind).toBe('fence')
      expect(solidWall.thickness).toBe(0.2)
      expect(solidWall.height).toBe(2.4)

      const painted = getText(
        await handleSetMaterial(operations, {
          targets: ['West Yard Wall'],
          color: '#f5f2eb',
        }),
      )
      expect(painted).toContain('Applied color #F5F2EB to 1 target')
      const updatedWall = operations.getNode(solidWall.id) as WallNode
      expect(updatedWall.slots?.a).toBeDefined()
      expect(updatedWall.slots?.b).toBeDefined()

      const listed = getText(await handleListFences(operations, { floor: 0 }))
      expect(listed).toContain('West Yard Wall')
      expect(listed).toContain('wall')

      expect(
        parseError(
          await handleCreateFence(operations, {
            style: 'wall',
            base: 'grounded',
            bss: { on: 'Front Yard / east' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      expect(
        parseError(
          await handleCreateFence(operations, {
            style: 'wall',
            bss: { on: 'Front Yard / east', gate: { width: 1.0 } },
          }),
        ).code,
      ).toBe('invalid_parameter')
    })

    it('rejects invalid fence inputs (gate_too_wide, glass+base, glass+gate, forbidden direction)', async () => {
      await handleCreateProject(operations, { name: 'Fence Errors', lot: { width: 5, depth: 20 } })

      expect(
        parseError(
          await handleCreateFence(operations, {
            style: 'glass',
            base: 'grounded',
            bss: { on: 'lot south edge' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      expect(
        parseError(
          await handleCreateFence(operations, {
            style: 'metal',
            bss: { on: 'lot south edge', gate: { width: 1.2 } },
          }),
        ).code,
      ).toBe('invalid_parameter')

      expect(
        parseError(
          await handleCreateFence(operations, {
            style: 'slat',
            bss: { on: 'lot south edge', length: 2.0, gate: { width: 1.9 } },
          }),
        ).code,
      ).toBe('gate_too_wide')

      expect(
        parseError(
          await handleCreateFence(operations, {
            bss: { on: 'lot front edge' },
          }),
        ).code,
      ).toBe('invalid_direction')

      expect(
        parseError(
          await handleCreateFence(operations, {
            bss: { on: 'lot south edge', length: 2.0, align: 'north' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      expect(
        parseError(
          await handleCreateFence(operations, {
            bss: { style: 'slat', on: 'lot south edge' },
          }),
        ).code,
      ).toBe('invalid_parameter')
    })
  })

  describe('Materials & Colors (search_materials & set_material)', () => {
    it('searches Pascal PBR material catalog without library: prefix and handles filters', async () => {
      const stucco = getText(await handleSearchMaterials(operations, { query: 'stucco' }))
      assertNoInternalTerminology(stucco)
      expect(stucco).toContain('1 material matched "stucco"')
      expect(stucco).toContain('- concrete-stucco | White Stucco [concrete]')
      expect(stucco).not.toContain('library:')

      const roofTiles = getText(
        await handleSearchMaterials(operations, { surface: 'roof', limit: 5 }),
      )
      expect(roofTiles).toContain('showing 5 of')

      expect(parseError(await handleSearchMaterials(operations, { category: 'nope' })).code).toBe(
        'invalid_parameter',
      )
      expect(parseError(await handleSearchMaterials(operations, { limit: 100 })).code).toBe(
        'invalid_parameter',
      )
    })

    it('paints rooms (interior walls via planWallPaint without touching adjacent room), exterior walls, floors, ceilings, openings, roofs, fences, stairs, exact colors, and reset', async () => {
      await handleCreateProject(operations, {
        name: 'Material House',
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
      await handleCreateRoom(operations, {
        name: 'Yard',
        bss: { width: 'full', depth: 3, north_of: 'Kitchen', outdoor: true },
      })
      await handleCreateOpening(operations, {
        kind: 'door',
        bss: { on: 'Living Room / south', width: 1.2 },
      })
      await handleCreateOpening(operations, {
        kind: 'window',
        bss: { on: 'Living Room / south', align: 'west', width: 1.0 },
      })
      await handleAddFloor(operations, { kind: 'standard' })
      await handleCreateStair(operations, {
        name: 'Stair 1',
        floor: 0,
        bss: { in: 'Kitchen', align: 'west', climb: 'north' },
      })
      await handleCreateFence(operations, {
        name: 'Front Fence',
        floor: 0,
        style: 'slat',
        bss: { on: 'lot south edge' },
      })
      await handleCreateRoof(operations, {
        name: 'Main Roof',
        floor: 1,
        type: 'flat',
        bss: { from: 'lot south edge', width: 'full', depth: 5 },
      })

      // 1. Paint shared wall interior ONLY for Living Room (Kitchen side stays untouched!)
      const wallPaintText = getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room / north wall'],
          surface: 'interior',
          material: 'concrete-stucco',
        }),
      )
      assertNoInternalTerminology(wallPaintText)
      expect(wallPaintText).toContain(
        'Applied material "concrete-stucco" to 1 target (interior): "Living Room / north wall".',
      )

      const rooms = operations.findNodes({ type: 'zone' }) as ZoneNode[]
      const living = rooms.find((r) => r.name === 'Living Room')!
      const kitchen = rooms.find((r) => r.name === 'Kitchen')!
      expect(living.wallOverrides?.some((o) => o.finish === 'library:concrete-stucco')).toBe(true)
      expect(kitchen.wallOverrides ?? []).toHaveLength(0)

      // 2. Paint Living Room floor vs Kitchen floor independently (even though they share a base slab)
      getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room'],
          surface: 'floor',
          material: 'wood-finewood27',
        }),
      )
      const livingAfterFloor = operations.getNode(living.id) as ZoneNode
      const kitchenAfterFloor = operations.getNode(kitchen.id) as ZoneNode
      expect(livingAfterFloor.floor?.finish).toBe('library:wood-finewood27')
      expect(kitchenAfterFloor.floor?.finish).toBeUndefined()

      // 3. Paint Living Room ceiling
      getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room'],
          surface: 'ceiling',
          material: 'concrete-stucco',
        }),
      )
      const livingCeiling = (operations.findNodes({ type: 'ceiling' }) as CeilingNode[]).find(
        (c) => c.zoneId === living.id,
      )!
      expect(livingCeiling.slots?.surface).toBe('library:concrete-stucco')

      // 4. Paint exact hex color on multiple targets (openings) and verify SceneMaterial created
      const colorText = getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room / south door 1', 'Living Room / south window 1'],
          part: 'frame',
          color: '#37474F',
        }),
      )
      expect(colorText).toContain(
        'Applied color #37474F to 2 targets (frame): "Living Room / south door 1", "Living Room / south window 1".',
      )
      const materials = operations.getMaterials?.() ?? operations.exportSceneGraph().materials ?? {}
      const customMat = Object.values(materials).find(
        (m) =>
          (m.material as { properties?: { color?: string } }).properties?.color?.toLowerCase() ===
          '#37474f',
      )
      expect(customMat).toBeDefined()
      const door = operations.findNodes({ type: 'door' })[0] as DoorNode
      const win = operations.findNodes({ type: 'window' })[0] as WindowNode
      expect(door.slots?.frame).toBe(`scene:${customMat!.id}`)
      expect(win.slots?.frame).toBe(`scene:${customMat!.id}`)

      // 5. Paint roof, fence, stair
      getText(
        await handleSetMaterial(operations, {
          targets: ['Main Roof'],
          part: 'top',
          material: 'roof-claytiles',
        }),
      )
      expect((operations.findNodes({ type: 'roof' })[0] as RoofNode).topMaterialPreset).toBe(
        'library:roof-claytiles',
      )

      getText(
        await handleSetMaterial(operations, {
          targets: ['Front Fence'],
          part: 'infill',
          color: '#4E342E',
        }),
      )
      expect((operations.findNodes({ type: 'fence' })[0] as FenceNode).slots?.infill).toMatch(
        /^scene:mat_/,
      )

      getText(
        await handleSetMaterial(operations, {
          targets: ['Stair 1'],
          material: 'wood-finewood27',
        }),
      )
      expect((operations.findNodes({ type: 'stair' })[0] as StairNode).slots?.treads).toBe(
        'library:wood-finewood27',
      )

      // 6. Reset material
      const resetText = getText(
        await handleSetMaterial(operations, {
          targets: ['Main Roof'],
          part: 'top',
          reset: true,
        }),
      )
      expect(resetText).toContain('Reset material to default on 1 target (top): "Main Roof".')
      expect(
        (operations.findNodes({ type: 'roof' })[0] as RoofNode).topMaterialPreset,
      ).toBeUndefined()

      // 7. Error checks
      expect(
        parseError(
          await handleSetMaterial(operations, {
            targets: ['Yard'],
            surface: 'ceiling',
            material: 'concrete-stucco',
          }),
        ).code,
      ).toBe('target_not_found')

      expect(
        parseError(
          await handleSetMaterial(operations, {
            targets: ['Living Room / south window 1'],
            part: 'panel',
            material: 'concrete-stucco',
          }),
        ).code,
      ).toBe('invalid_parameter')

      expect(
        parseError(
          await handleSetMaterial(operations, {
            targets: ['Living Room'],
            color: 'red',
          }),
        ).code,
      ).toBe('invalid_color')

      expect(
        parseError(
          await handleSetMaterial(operations, {
            targets: ['Living Room'],
            material: 'not-a-real-material-xyz',
          }),
        ).code,
      ).toBe('unknown_material')
    })

    it('treats wall face bordering an outdoor room (Front Yard) as exterior when painting surface: "exterior"', async () => {
      await handleCreateProject(operations, {
        name: 'Townhouse Yard',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Front Yard',
        bss: { width: 'full', depth: 3.0, from: 'lot south edge', outdoor: true },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, north_of: 'Front Yard' },
      })

      // Paint Living Room interior walls first
      getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room'],
          surface: 'walls',
          color: '#EAE0D5',
        }),
      )

      // Paint Living Room / south wall exterior face (bordering Front Yard)
      const southExtText = getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room / south wall'],
          surface: 'exterior',
          color: '#F5F5F0',
        }),
      )
      expect(southExtText).toContain(
        'Applied color #F5F5F0 to 1 target (exterior): "Living Room / south wall".',
      )

      // Also verify painting the whole room with surface: "exterior" succeeds
      const roomExtText = getText(
        await handleSetMaterial(operations, {
          targets: ['Living Room'],
          surface: 'exterior',
          material: 'concrete-stucco',
        }),
      )
      expect(roomExtText).toContain(
        'Applied material "concrete-stucco" to 1 target (exterior): "Living Room".',
      )

      // Verify interior face override for Living Room was NOT overwritten by exterior paint
      const living = (operations.findNodes({ type: 'zone' }) as ZoneNode[]).find(
        (r) => r.name === 'Living Room',
      )!
      const materials = operations.getMaterials?.() ?? operations.exportSceneGraph().materials ?? {}
      const interiorMat = Object.values(materials).find(
        (m) =>
          (m.material as { properties?: { color?: string } }).properties?.color?.toLowerCase() ===
          '#eae0d5',
      )
      expect(interiorMat).toBeDefined()
      expect(living.wallOverrides?.length).toBeGreaterThan(0)
      expect(living.wallOverrides!.every((o) => o.finish === `scene:${interiorMat!.id}`)).toBe(true)

      // Verify the outward face on the south wall has concrete-stucco
      const southWalls = (operations.findNodes({ type: 'wall' }) as WallNode[]).filter(
        (w) => Math.abs(w.start[1] - 7.0) < 0.05 && Math.abs(w.end[1] - 7.0) < 0.05,
      )
      expect(southWalls.length).toBeGreaterThan(0)
      for (const sw of southWalls) {
        const hasExteriorStucco =
          sw.slots?.a === 'library:concrete-stucco' || sw.slots?.b === 'library:concrete-stucco'
        expect(hasExteriorStucco).toBe(true)
      }
    })
  })

  describe('Rename sync & MCP protocol integration', () => {
    it('syncs room and light well renames into RoofNode and FenceNode metadata.bss', async () => {
      await handleCreateProject(operations, { name: 'Rename Sync', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Balcony',
        bss: { width: 'full', depth: 2, from: 'lot south edge', outdoor: true },
      })
      await handleAddFloor(operations, { kind: 'roof' })
      await handleCreateRoom(operations, {
        name: 'Altar Room',
        floor: 'roof',
        bss: { width: 'full', depth: 4, from: 'lot north edge' },
      })
      await handleCreateLightWell(operations, {
        name: 'Air Shaft',
        floor: 'roof',
        bss: { width: 1.5, depth: 1.5, south_of: 'Altar Room', align: 'center' },
      })

      await handleCreateFence(operations, {
        name: 'Balcony Guard',
        floor: 0,
        style: 'glass',
        bss: { on: 'Balcony / south' },
      })
      await handleCreateRoof(operations, {
        name: 'Altar Roof',
        floor: 'roof',
        bss: { over: 'Altar Room' },
      })
      await handleCreateRoof(operations, {
        name: 'Shaft Canopy',
        floor: 'roof',
        type: 'shed',
        system: 'glazed',
        bss: { over: 'Air Shaft' },
      })

      getText(await handleUpdateRoom(operations, { name: 'Balcony', new_name: 'Front Terrace' }))
      getText(await handleUpdateRoom(operations, { name: 'Altar Room', new_name: 'Phòng thờ' }))
      getText(
        await handleUpdateLightWell(operations, { name: 'Air Shaft', new_name: 'Light Well 1' }),
      )

      const fencesText = getText(await handleListFences(operations))
      expect(fencesText).toContain('"on":"Front Terrace / south"')

      const roofsText = getText(await handleListRoofs(operations))
      expect(roofsText).toContain('"over":"Phòng thờ"')
      expect(roofsText).toContain('"over":"Light Well 1"')
    })

    it('registers all 10 Group 7 tools via MCP protocol without leaking Pascal terms', async () => {
      const isolatedBridge = new SceneBridge({
        runtime: createIsolatedSceneRuntime('exterior-e2e'),
      })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const names = [
          'create_roof',
          'update_roof',
          'remove_roof',
          'list_roofs',
          'create_fence',
          'update_fence',
          'remove_fence',
          'list_fences',
          'search_materials',
          'set_material',
        ]
        const found = listed.tools.filter((t) => names.includes(t.name))
        expect(found).toHaveLength(10)
        for (const t of found) {
          assertNoInternalTerminology(JSON.stringify(t))
        }

        await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E Exterior', lot: { width: 5, depth: 20 } },
        })
        await client.callTool({
          name: 'create_room',
          arguments: {
            name: 'Living Room',
            bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
          },
        })
        const roofRes = await client.callTool({
          name: 'create_roof',
          arguments: { type: 'gable', bss: { cover: 'floor' } },
        })
        expect(roofRes.isError).toBeFalsy()
        assertNoInternalTerminology((roofRes.content as Array<{ text: string }>)[0]!.text)

        const fenceRes = await client.callTool({
          name: 'create_fence',
          arguments: { bss: { on: 'lot south edge', gate: { leaf: 'double' } } },
        })
        expect(fenceRes.isError).toBeFalsy()
        assertNoInternalTerminology((fenceRes.content as Array<{ text: string }>)[0]!.text)

        const matSearch = await client.callTool({
          name: 'search_materials',
          arguments: { query: 'stucco', limit: 3 },
        })
        expect(matSearch.isError).toBeFalsy()
        assertNoInternalTerminology((matSearch.content as Array<{ text: string }>)[0]!.text)

        const setMat = await client.callTool({
          name: 'set_material',
          arguments: {
            targets: ['Living Room / south wall'],
            surface: 'exterior',
            material: 'concrete-stucco',
          },
        })
        expect(setMat.isError).toBeFalsy()
        assertNoInternalTerminology((setMat.content as Array<{ text: string }>)[0]!.text)
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
