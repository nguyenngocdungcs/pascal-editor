// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import {
  type AnyNodeId,
  type DoorNode,
  type ItemNode,
  type LevelNode,
  WallNode,
  WindowNode,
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
import { handleCreateElevator, handleCreateLightWell, handleCreateStair } from '../cross-floor'
import { handleCreateFence, handleCreateRoof } from '../exterior'
import { handleAddFloor } from '../floors'
import { handleCreateItem } from '../items'
import { handleCreateOpening } from '../openings'
import { handleCreateProject } from '../project-lot'
import { handleCreateRoom } from '../rooms'
import { handleCheckDesign, handleViewPlan } from './index'

class MockSceneStore implements SceneStore {
  readonly backend = 'sqlite' as const
  readonly saveCalls: SceneSaveOptions[] = []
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
    return `2026-12-03T11:00:${String(this.clockTick).padStart(2, '0')}.000Z`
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

function addManualZone(
  operations: SceneOperations,
  floorId: LevelNode['id'],
  id: string,
  name: string,
  rect: { minX: number; maxX: number; minZ: number; maxZ: number },
): void {
  const zone: ZoneNode = {
    id: id as ZoneNode['id'],
    object: 'node',
    type: 'zone',
    name,
    parentId: floorId,
    visible: true,
    polygon: [
      [rect.minX, rect.minZ],
      [rect.maxX, rect.minZ],
      [rect.maxX, rect.maxZ],
      [rect.minX, rect.maxZ],
    ],
    holes: [],
    autoFromWalls: false,
    boundaryWallIds: [],
    boundarySeparatorIds: [],
    spaceRole: 'room',
    roomNumber: '',
    enclosureStatus: 'auto',
    floorFinish: '',
    wallFinish: '',
    ceilingFinish: '',
    ceilingHeight: 3.3,
    occupancy: '',
    clearDimensionPolicy: 'none',
    color: '#3b82f6',
    metadata: {},
  }
  operations.createNode(zone, floorId)
}

describe('Read & Check MCP tools (Group 8 v1)', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('read-check-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('view_plan', () => {
    it('returns no_active_project and unknown_floor errors appropriately', async () => {
      expect(parseError(await handleViewPlan(operations, {})).code).toBe('no_active_project')

      await handleCreateProject(operations, { name: 'View House', lot: { width: 5, depth: 20 } })
      expect(parseError(await handleViewPlan(operations, { floor: 3 })).code).toBe('unknown_floor')
    })

    it('renders empty message when floor has no rooms, and renders 0.25m ASCII plan with N top, S bottom, walls, room codes, and legend', async () => {
      await handleCreateProject(operations, { name: 'Plan House', lot: { width: 5, depth: 20 } })

      const emptyPlan = getText(await handleViewPlan(operations, {}))
      expect(emptyPlan).toBe(
        [
          'Plan for floor 0 ("Ground floor") — Lot 5.0 x 20.0 m (1 char = 0.25 m, N = top)',
          'No rooms on floor 0 yet. Call create_room to add one.',
        ].join('\n'),
      )

      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4.0, north_of: 'Living Room' },
      })

      const savesBefore = store.saveCalls.length
      const plan = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan)
      expect(store.saveCalls).toHaveLength(savesBefore)

      const lines = plan.split('\n')
      expect(lines[0]).toBe(
        'Plan for floor 0 ("Ground floor") — Lot 5.0 x 20.0 m (1 char = 0.25 m, N = top)',
      )
      expect(plan).toContain('N (lot north edge)')
      expect(plan).toContain('S (lot south edge / front gate)')
      // 5.0 m / 0.25 m = 20 chars inside +--------------------+
      expect(plan).toContain('+--------------------+')
      // 20.0 m / 0.25 m = 80 interior rows
      const gridRows = lines.filter((l) => l.startsWith('|') && l.endsWith('|'))
      expect(gridRows).toHaveLength(80)
      expect(gridRows[0]).toBe('|....................|') // North empty yard
      expect(gridRows[79]).toBe('|....................|') // South 3m setback
      expect(plan).toContain('#')
      expect(plan).toContain('R1')
      expect(plan).toContain('R2')
      // R2 (Kitchen, north) appears above R1 (Living Room, south) in the ASCII grid
      const r2Row = gridRows.findIndex((r) => r.includes('R2'))
      const r1Row = gridRows.findIndex((r) => r.includes('R1'))
      expect(r2Row).toBeGreaterThan(-1)
      expect(r1Row).toBeGreaterThan(r2Row)

      expect(plan).toContain('Legend:')
      expect(plan).toContain('- R1: Living Room (4.8 x 5.0 m, 24.0 m²)')
      expect(plan).toContain('- R2: Kitchen (4.8 x 4.0 m, 19.2 m²)')
    })

    it('renders open_sides separator as an open gap without # while keeping adjacent wall as # and 0 warnings', async () => {
      await handleCreateProject(operations, {
        name: 'Open Plan House',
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
        bss: {
          width: 1.0,
          depth: 3.0,
          north_of: 'Sảnh thang',
          align: 'east',
          open_sides: ['south'],
        },
      })

      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      const plan = getText(await handleViewPlan(operations, { floor: 0 }))
      const gridRows = plan.split('\n').filter((l) => l.startsWith('|') && l.endsWith('|'))
      // Row at z = 4.0 m (south boundary of Phòng ngủ 4 & Hành lang sau 2):
      // y = -10.0 to 10.0 -> (4.0 - (-10.0)) / 0.25 = row 56.
      // Cols inside |...|: 0..15 (x = -2.4..1.4) are '#', cols 16..18 (1.0 m open passage) are ' ', col 19 (x = 2.4) is '#'.
      const sharedRow = gridRows[56]!
      expect(sharedRow).toBe('|################   #|')
    })
  })

  describe('check_design', () => {
    it('returns no_active_project and unknown_floor errors', async () => {
      expect(parseError(await handleCheckDesign(operations, {})).code).toBe('no_active_project')
      await handleCreateProject(operations, { name: 'Check House', lot: { width: 5, depth: 20 } })
      expect(parseError(await handleCheckDesign(operations, { floor: 'roof' })).code).toBe(
        'unknown_floor',
      )
    })

    it('passes cleanly when rooms are valid, inside lot, non-overlapping, and enclosed', async () => {
      await handleCreateProject(operations, { name: 'Clean House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4.0, north_of: 'Living Room' },
      })

      const text = getText(await handleCheckDesign(operations, {}))
      expect(text).toBe('Design check passed: 0 warnings.')
    })

    it('detects room_overlap, outside_lot, and open_wall without exposing Pascal IDs', async () => {
      await handleCreateProject(operations, {
        name: 'Broken House',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {})

      const floors = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      const floor0 = floors[0]!
      const floor1 = floors[1]!

      // 1. room_overlap on floor 0: Kitchen [-2.4..2.4, -2..2] and Bedroom 2 [-2.4..2.4, 1.75..4.75] -> 4.8 * 0.25 = 1.2 m²
      addManualZone(operations, floor0.id, 'zone_kitchen', 'Kitchen', {
        minX: -2.4,
        maxX: 2.4,
        minZ: -2,
        maxZ: 2,
      })
      addManualZone(operations, floor0.id, 'zone_bed2', 'Bedroom 2', {
        minX: -2.4,
        maxX: 2.4,
        minZ: 1.75,
        maxZ: 4.75,
      })

      // 2. outside_lot on floor 0: Garage extending 0.5 m past lot south edge (z = 10.5 > 10.0)
      addManualZone(operations, floor0.id, 'zone_garage', 'Garage', {
        minX: -2.4,
        maxX: 2.4,
        minZ: 6,
        maxZ: 10.5,
      })

      // 3. open_wall on floor 1: Bedroom 1 with a 0.3 m gap in the north wall
      addManualZone(operations, floor1.id, 'zone_bed1', 'Bedroom 1', {
        minX: -2.4,
        maxX: 2.4,
        minZ: 2,
        maxZ: 7,
      })
      operations.createNode(
        WallNode.parse({
          id: 'wall_f1_west',
          parentId: floor1.id,
          start: [-2.4, 2],
          end: [-2.4, 7],
          thickness: 0.2,
        }),
        floor1.id,
      )
      operations.createNode(
        WallNode.parse({
          id: 'wall_f1_south',
          parentId: floor1.id,
          start: [-2.4, 7],
          end: [2.4, 7],
          thickness: 0.1,
        }),
        floor1.id,
      )
      operations.createNode(
        WallNode.parse({
          id: 'wall_f1_east',
          parentId: floor1.id,
          start: [2.4, 7],
          end: [2.4, 2],
          thickness: 0.2,
        }),
        floor1.id,
      )
      // Stops 0.3 m short of [2.4, 2]
      operations.createNode(
        WallNode.parse({
          id: 'wall_f1_north_gap',
          parentId: floor1.id,
          start: [-2.4, 2],
          end: [2.1, 2],
          thickness: 0.1,
        }),
        floor1.id,
      )

      const reportAll = getText(await handleCheckDesign(operations, {}))
      assertNoInternalTerminology(reportAll)
      expect(reportAll).toContain(
        '[room_overlap] Floor 0: "Bedroom 2" overlaps "Kitchen" by 1.2 m².',
      )
      expect(reportAll).toContain(
        '[outside_lot] Floor 0: "Garage" extends 0.5 m past lot south edge.',
      )
      expect(reportAll).toContain('[open_wall] Floor 1: wall near "Bedroom 1" has an open end')
      expect(reportAll).toContain('0.2 m')

      // Filter to floor 1 only
      const reportFloor1 = getText(await handleCheckDesign(operations, { floor: 1 }))
      expect(reportFloor1).not.toContain('Floor 0')
      expect(reportFloor1).toContain('[open_wall] Floor 1: wall near "Bedroom 1"')
    })

    it('reports warning on create_room when creating a room outside the lot or overlapping via BSS', async () => {
      await handleCreateProject(operations, {
        name: 'Warning Count House',
        lot: { width: 5, depth: 20 },
      })

      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })

      // Overlap Living Room [2, 7] with Kitchen [0, 4] -> 2.0 m overlap
      const overlapRes = getText(
        await handleCreateRoom(operations, {
          name: 'Kitchen',
          bss: { width: 'full', depth: 4, at: { x: 0.1, z: 6.0 } },
        }),
      )
      expect(overlapRes).toContain('1 new warning. Call check_design to read it.')

      const checkText = getText(await handleCheckDesign(operations, {}))
      expect(checkText).toContain('[room_overlap]')
      expect(checkText).toContain('overlaps')
    })
  })

  describe('view_plan & check_design (Group 8 v2)', () => {
    it('renders D and W on walls and adds Openings legend in view_plan', async () => {
      await handleCreateProject(operations, { name: 'Plan v2 House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4.0, north_of: 'Living Room' },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', width: 1.8, height: 2.2, type: 'double' },
        }),
      )
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Kitchen / north', width: 1.2, height: 1.4, sill: 0.9, type: 'sliding' },
        }),
      )
      // Also add a narrow 0.3 m window on east wall to ensure minimum 1-char rendering
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Living Room / east', width: 0.3, height: 1.0, sill: 1.0 },
        }),
      )

      const plan = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan)
      expect(plan).toContain('D')
      expect(plan).toContain('W')
      expect(plan).toContain('Openings:')
      expect(plan).toContain('- D: Living Room / south door 1 (double, 1.8 x 2.2 m)')
      expect(plan).toContain('- W: Kitchen / north window 1 (sliding, 1.2 x 1.4 m, sill 0.9 m)')
      expect(plan).toContain('- W: Living Room / east window 1 (fixed, 0.3 x 1.0 m, sill 1.0 m)')

      // Verify D appears on south wall row (z = 7.0 -> row (7 - (-10))/0.25 = 68)
      const gridRows = plan.split('\n').filter((l) => l.startsWith('|') && l.endsWith('|'))
      expect(gridRows[68]).toContain('D')
      // Verify W appears on Kitchen north wall row (z = -2.0 -> row (-2 - (-10))/0.25 = 32)
      expect(gridRows[32]).toContain('W')
    })

    it('detects opening_out_of_bounds (horizontal & vertical) and opening_overlap without exposing Pascal IDs', async () => {
      await handleCreateProject(operations, {
        name: 'Check v2 House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', width: 0.9, height: 2.2 },
        }),
      )

      const door = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!
      const southWall = operations.getNode(door.parentId as AnyNodeId) as WallNode

      // 1. Move door out of wall horizontally (spans -0.15 to 0.75 m)
      operations.updateNode(door.id, { position: [0.3, 1.1, 0] })

      // 2. Add a window overlapping vertically/horizontally on the same wall, plus a tall window
      // loaded in the graph to verify vertical opening_out_of_bounds detection
      operations.createNode(
        WindowNode.parse({
          id: 'window_overlap_test',
          name: 'Living Room / south window 1',
          parentId: southWall.id,
          wallId: southWall.id,
          position: [0.5, 1.5, 0],
          width: 1.0,
          height: 1.4,
        }),
        southWall.id,
      )
      operations.createNode(
        WindowNode.parse({
          id: 'window_tall_test',
          name: 'Living Room / south window 2',
          parentId: southWall.id,
          wallId: southWall.id,
          position: [3.5, 1.5, 0],
          width: 1.0,
          height: 1.4,
        }),
        southWall.id,
      )
      const graph = operations.exportSceneGraph()
      const tallWin = graph.nodes['window_tall_test' as keyof typeof graph.nodes] as WindowNode
      tallWin.position = [3.5, 3.2, 0] // top = 3.9 > 3.6 m wall height
      operations.loadJSON(graph)

      const report = getText(await handleCheckDesign(operations, { floor: 0 }))
      assertNoInternalTerminology(report)
      expect(report).toContain(
        '[opening_out_of_bounds] Floor 0: "Living Room / south door 1" extends outside its wall',
      )
      expect(report).toContain(
        '[opening_out_of_bounds] Floor 0: "Living Room / south window 2" exceeds its wall height',
      )
      expect(report).toContain(
        '[opening_overlap] Floor 0: "Living Room / south window 1" overlaps "Living Room / south door 1" on the same wall.',
      )
      // window 2 at x=3.5 does not overlap window 1 (x=0.5) or door (x=0.3)
      expect(report).not.toContain('"Living Room / south window 2" overlaps')
    })

    it('does not report opening_overlap when two openings on the same wall are separated vertically or horizontally', async () => {
      await handleCreateProject(operations, { name: 'Stacked House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Living Room / south', width: 1.2, height: 1.0, sill: 0.5, align: 'center' },
        }),
      )
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Living Room / south', width: 1.2, height: 0.8, sill: 2.0, align: 'center' },
        }),
      )

      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })
  })

  describe('view_plan & check_design (Group 8 v3)', () => {
    it('renders S, O, L on ASCII plan with S > O > L priority and adds Stairs, Stair openings, Light wells legends', async () => {
      await handleCreateProject(operations, { name: 'Plan v3 House', lot: { width: 5, depth: 20 } })
      await handleAddFloor(operations, {}) // floor 1
      await handleAddFloor(operations, {}) // floor 2

      await handleCreateRoom(operations, {
        name: 'Hall 0',
        floor: 0,
        bss: { width: 'full', depth: 5.5, from: 'lot south edge', gap: 2.75 },
      })
      await handleCreateRoom(operations, {
        name: 'Hall 1',
        floor: 1,
        bss: { above: 'Hall 0' },
      })
      await handleCreateRoom(operations, {
        name: 'Hall 2',
        floor: 2,
        bss: { above: 'Hall 1' },
      })

      getText(
        await handleCreateStair(operations, {
          name: 'Stair 1',
          floor: 0,
          bss: { in: 'Hall 0', align: 'west', layout: 'u', climb: 'north', turn: 'east' },
        }),
      )
      getText(
        await handleCreateStair(operations, {
          name: 'Stair 2',
          floor: 1,
          bss: { above: 'Stair 1' },
        }),
      )
      getText(
        await handleCreateLightWell(operations, {
          name: 'Light Well 1',
          floor: 1,
          bss: { width: 1.5, depth: 2.0, in: 'Hall 1', align: 'east' },
        }),
      )

      // Floor 0 has S (Stair 1)
      const plan0 = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan0)
      expect(plan0).toContain('S')
      expect(plan0).toContain('Stairs:')
      expect(plan0).toContain('- S: Stair 1 (floor 0 -> 1, U-shape, climbs north -> east,')
      expect(plan0).not.toContain('Stair openings:')
      expect(plan0).not.toContain('Light wells:')

      // Floor 1 has L (Light Well 1), O (Opening for Stair 1), and S (Stair 2) stacked on O -> S overwrites O
      const plan1 = getText(await handleViewPlan(operations, { floor: 1 }))
      assertNoInternalTerminology(plan1)
      expect(plan1).toContain('L')
      expect(plan1).toContain('S')
      expect(plan1).toContain('Stairs:')
      expect(plan1).toContain('- S: Stair 2 (floor 1 -> 2, U-shape, climbs north -> east,')
      expect(plan1).toContain('Stair openings:')
      expect(plan1).toContain('- O: Opening for Stair 1 (from floor 0,')
      expect(plan1).toContain('Light wells:')
      expect(plan1).toContain('- L: Light Well 1 (floor 1, 1.5 x 2.0 m)')

      // Floor 2 (top floor) has O (Opening for Stair 2) with no stair on top
      const plan2 = getText(await handleViewPlan(operations, { floor: 2 }))
      assertNoInternalTerminology(plan2)
      expect(plan2).toContain('O')
      expect(plan2).toContain('Stair openings:')
      expect(plan2).toContain('- O: Opening for Stair 2 (from floor 1,')
      expect(plan2).not.toContain('Stairs:')

      // Stacked valid layout should have 0 warnings (no false cross_floor_overlap between Stair 2 & Opening for Stair 1, and no false stair_wall_collision on perimeter walls)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('detects cross_floor_outside_lot, cross_floor_overlap (including stair opening vs light well), and stair_wall_collision on both departure and destination floors', async () => {
      await handleCreateProject(operations, {
        name: 'Check v3 House',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {}) // floor 1

      await handleCreateRoom(operations, {
        name: 'Hall 0',
        floor: 0,
        bss: { width: 'full', depth: 5.5, from: 'lot south edge', gap: 2.75 },
      })
      await handleCreateRoom(operations, {
        name: 'Hall 1',
        floor: 1,
        bss: { above: 'Hall 0' },
      })

      // 1. Stair 1 inside Hall 0, aligned west
      getText(
        await handleCreateStair(operations, {
          name: 'Stair 1',
          floor: 0,
          bss: { in: 'Hall 0', align: 'west', layout: 'u', climb: 'north', turn: 'east' },
        }),
      )

      // 2. Stair 2 extending past east lot edge and overlapping Stair 1
      getText(
        await handleCreateStair(operations, {
          name: 'Stair 2',
          floor: 0,
          bss: {
            from: 'lot east edge',
            gap: 0,
            align: 'south',
            layout: 'straight',
            climb: 'north',
          },
        }),
      )
      const stair2 = operations.findNodes({ type: 'stair' }).find((s) => s.name === 'Stair 2')!
      // Push Stair 2 past east edge by 0.4 m
      operations.updateNode(stair2.id, { position: [2.9, 0, 5.0] })

      // 3. Light Well 1 on floor 1 overlapping Opening for Stair 1
      getText(
        await handleCreateLightWell(operations, {
          name: 'Light Well 1',
          floor: 1,
          bss: { width: 1.5, depth: 2.0, in: 'Hall 1', align: 'west' },
        }),
      )

      // 4. Add a wall on floor 0 colliding with Stair 1 AND a wall on floor 1 colliding with Opening for Stair 1
      const floors = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      operations.createNode(
        WallNode.parse({
          id: 'wall_f0_collide',
          parentId: floors[0]!.id,
          start: [-2.4, 4.5],
          end: [0.0, 4.5],
          thickness: 0.1,
        }),
        floors[0]!.id,
      )
      operations.createNode(
        WallNode.parse({
          id: 'wall_f1_collide',
          parentId: floors[1]!.id,
          start: [-1.5, 2.0],
          end: [-1.5, 7.0],
          thickness: 0.1,
        }),
        floors[1]!.id,
      )

      const report = getText(await handleCheckDesign(operations, {}))
      assertNoInternalTerminology(report)
      expect(report).toContain('[cross_floor_outside_lot] Floor 0: Stair "Stair 2" extends')
      expect(report).toContain('past the east lot edge.')
      expect(report).toContain(
        '[cross_floor_overlap] Floor 1: Light well "Light Well 1" overlaps stair opening for "Stair 1".',
      )
      expect(report).toContain(
        '[stair_wall_collision] Floor 0: Stair "Stair 1" collides with a wall on floor 0.',
      )
      expect(report).toContain(
        '[stair_wall_collision] Floor 1: Stair opening for "Stair 1" collides with a wall on floor 1.',
      )
    })
  })

  describe('view_plan & check_design (Group 8 v4)', () => {
    it('renders floor items as a..z (and * past 26) without overwriting #, D, W, S, O, L and adds Items legend', async () => {
      await handleCreateProject(operations, { name: 'Plan v4 House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        floor: 0,
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', width: 0.9, height: 2.2 },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'rectangular-carpet',
          floor: 0,
          bss: { in: 'Living Room', align: 'center' },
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
          asset: 'tv-stand',
          floor: 0,
          bss: { against: 'Living Room / east wall' },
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
          asset: 'air-conditioning',
          floor: 0,
          bss: { against: 'Living Room / north wall' },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'ceiling-lamp',
          floor: 0,
          bss: { in: 'Living Room' },
        }),
      )

      const plan = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan)
      expect(plan).toContain('Items:')
      expect(plan).toContain('- a: Sofa 1 (sofa, 2.06 x 1.01 m, facing east)')
      expect(plan).toContain('- b: TV Stand 1 (tv-stand, 1.86 x 0.32 m, facing west)')
      expect(plan).toContain(
        '- rug: Rectangular Carpet 1 (rectangular-carpet, 2.78 x 1.81 m, facing south)',
      )
      expect(plan).toContain(
        '- wall: Air Conditioning 1 (air-conditioning, Living Room / north wall, elevation 2.2 m)',
      )
      expect(plan).toContain('- ceiling: Ceiling Lamp 1 (ceiling-lamp, 0.55 x 0.55 m)')
      expect(plan).toContain('- on TV Stand 1: Television 1 (television, 1.62 x 0.38 m)')

      // Verify grid shows a, b and preserves # and D
      const gridRows = plan.split('\n').filter((l) => l.startsWith('|') && l.endsWith('|'))
      expect(gridRows.some((r) => r.includes('a'))).toBe(true)
      expect(gridRows.some((r) => r.includes('b'))).toBe(true)
      expect(gridRows[68]).toContain('D')

      // Verify clean design has 0 warnings (rug under sofa/tv-stand & television on tv-stand ignored!)
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // Add 25 more small items so total floor non-underlay items = 27 -> 27th gets '*'
      for (let i = 0; i < 25; i++) {
        const col = i % 5
        const row = Math.floor(i / 5)
        getText(
          await handleCreateItem(operations, {
            asset: 'books',
            floor: 0,
            name: `ZBook ${String(i + 1).padStart(2, '0')}`,
            bss: { at: { x: -1.0 + col * 0.4, z: 3.0 + row * 0.4 } },
          }),
        )
      }
      const planOverflow = getText(await handleViewPlan(operations, { floor: 0 }))
      expect(planOverflow).toContain('- *: ZBook 25')
    })

    it('detects item_outside_lot, item_overlap, and item_wall_collision without false positives', async () => {
      await handleCreateProject(operations, {
        name: 'Check v4 House',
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

      // 1. item_outside_lot: Tesla extending past south lot edge (z = 10.0)
      getText(
        await handleCreateItem(operations, {
          asset: 'tesla',
          floor: 0,
          bss: { at: { x: 0, z: 8.0 } },
        }),
      )
      const tesla = (operations.findNodes({ type: 'item' }) as ItemNode[]).find(
        (i) => i.name === 'Tesla Model Y 1',
      )!
      // Shift south so maxZ = 8.0 + 4.76/2 + 0.02 = 10.4 -> 0.4 m overshoot
      operations.updateNode(tesla.id, { position: [0, 0, 8.02] })

      // 2. item_overlap: Coffee Table 1 overlapping Sofa 1 inside Living Room
      getText(
        await handleCreateItem(operations, {
          asset: 'sofa',
          floor: 0,
          bss: { in: 'Living Room', align: 'center' },
        }),
      )
      getText(
        await handleCreateItem(operations, {
          asset: 'coffee-table',
          floor: 0,
          bss: { in: 'Living Room', align: 'center' },
        }),
      )

      // 3. item_wall_collision: Double Bed 1 placed across the shared wall at z = 2.0
      getText(
        await handleCreateItem(operations, {
          asset: 'double-bed',
          floor: 0,
          bss: { at: { x: 0, z: 2.0 }, facing: 'south' },
        }),
      )

      // Wall-attached Air Conditioning 1 must NOT trigger item_wall_collision
      getText(
        await handleCreateItem(operations, {
          asset: 'air-conditioning',
          floor: 0,
          bss: { against: 'Kitchen / north wall' },
        }),
      )

      const report = getText(await handleCheckDesign(operations, { floor: 0 }))
      assertNoInternalTerminology(report)
      expect(report).toContain(
        '[item_outside_lot] Floor 0: Item "Tesla Model Y 1" extends 0.4 m past the south lot edge.',
      )
      expect(report).toContain('[item_overlap] Floor 0: Item "Sofa 1" overlaps "Coffee Table 1".')
      expect(report).toContain(
        '[item_wall_collision] Floor 0: Item "Double Bed 1" collides with a wall on floor 0.',
      )
      expect(report).not.toContain('Air Conditioning 1')
    })
  })

  describe('view_plan & check_design (Group 8 v5)', () => {
    it('renders fences/railings (=), gates (G), and adds Fences & Railings + Roofs legends in view_plan without rendering railings as #', async () => {
      await handleCreateProject(operations, { name: 'V5 Plan House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })
      getText(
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

      await handleAddFloor(operations, { kind: 'standard' })
      await handleCreateRoom(operations, {
        name: 'Balcony 1',
        floor: 1,
        bss: { width: 'full', depth: 2.0, from: 'lot south edge', outdoor: true },
      })
      getText(
        await handleCreateFence(operations, {
          name: 'Balcony Railing',
          floor: 1,
          style: 'glass',
          bss: { on: 'Balcony 1 / south', height: 1.1 },
        }),
      )
      getText(
        await handleCreateRoof(operations, {
          name: 'Roof 1',
          floor: 1,
          type: 'gable',
          bss: { cover: 'floor', pitch: 30, overhang: 0.6 },
        }),
      )

      const plan0 = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan0)
      expect(plan0).toContain('=')
      expect(plan0).toContain('G')
      expect(plan0).toContain('Fences & Railings:')
      expect(plan0).toContain('- =: Front Fence (slat, 5.0 m, height 2.2 m, double gate 3.2 m)')

      const plan1 = getText(await handleViewPlan(operations, { floor: 1 }))
      assertNoInternalTerminology(plan1)
      expect(plan1).toContain('=')
      expect(plan1).not.toContain('#') // Balcony 1 is outdoor and Balcony Railing is a railing wall, not a # wall
      expect(plan1).toContain('Fences & Railings:')
      expect(plan1).toContain('- =: Balcony Railing (glass, 4.8 m, height 1.1 m)')
      expect(plan1).toContain('Roofs:')
      expect(plan1).toContain(
        '- Roof 1: gable (standard), pitch 30 deg, overhang 0.6 m, covering floor',
      )
    })

    it('detects fence_outside_lot, roof_outside_lot, roof_unsupported and excludes railing walls from open_wall', async () => {
      await handleCreateProject(operations, {
        name: 'V5 Check House',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })

      // Valid front fence on lot south edge must produce 0 warnings
      getText(
        await handleCreateFence(operations, {
          name: 'Front Fence',
          floor: 0,
          style: 'slat',
          bss: { on: 'lot south edge' },
        }),
      )
      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )

      // Open-ended U-shaped glass railing on floor 1 must NOT trigger open_wall
      await handleAddFloor(operations, { kind: 'standard' })
      getText(
        await handleCreateFence(operations, {
          name: 'Terrace Rail',
          floor: 1,
          style: 'glass',
          bss: { from_point: { x: 0.5, z: 3.0 }, to_point: { x: 4.5, z: 3.0 } },
        }),
      )
      expect(getText(await handleCheckDesign(operations, { floor: 1 }))).toBe(
        'Design check passed: 0 warnings.',
      )

      // 1. fence_outside_lot: extends 0.5 m past south lot edge
      getText(
        await handleCreateFence(operations, {
          name: 'Bad Railing',
          floor: 1,
          style: 'glass',
          bss: { from_point: { x: 0.5, z: -0.5 }, to_point: { x: 4.5, z: -0.5 } },
        }),
      )

      // 2. roof_outside_lot: extends 0.6 m past east/west lot edge via overhang on full-lot room,
      // AND 3. roof_unsupported: roof placed on floor 1 where there are no rooms or structural walls underneath
      getText(
        await handleCreateRoof(operations, {
          name: 'Floating Roof',
          floor: 1,
          type: 'flat',
          bss: { from: 'lot south edge', width: 'full', depth: 4.0, overhang: 0.6 },
        }),
      )

      const report = getText(await handleCheckDesign(operations, { floor: 1 }))
      assertNoInternalTerminology(report)
      expect(report).toContain(
        '[fence_outside_lot] Floor 1: Fence "Bad Railing" extends 0.5 m past the south lot edge.',
      )
      expect(report).toContain('[roof_outside_lot] Floor 1: Roof "Floating Roof" extends')
      expect(report).toContain(
        '[roof_unsupported] Floor 1: Roof "Floating Roof" has no rooms or walls underneath on floor 1.',
      )
      expect(report).not.toContain('[open_wall]')
    })

    it('view_plan places parent room code outside center hole and reports true remaining area', async () => {
      await handleCreateProject(operations, {
        name: 'Holed Plan House',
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

      const plan = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan)
      // True remaining area: 5.8 * 6.0 - 2.0 * 2.0 = 34.8 - 4.0 = 30.8 m²
      expect(plan).toContain('Living & Kitchen (5.8 x 6.0 m, 30.8 m²)')
      expect(plan).toContain('Elevator Shaft (2.0 x 2.0 m, 4.0 m²)')

      // Both R1 and R2 appear distinctly in the ASCII grid (R1 was NOT overwritten by R2 in center hole)
      expect(plan).toContain('R1')
      expect(plan).toContain('R2')
    })

    it('does not report room_overlap for 2-level nested rooms (ancestor-descendant via bss.in)', async () => {
      await handleCreateProject(operations, {
        name: 'Multi-Level Nest Check',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Floor 1 Hall',
        floor: 1,
        bss: { width: 'full', depth: 11.0, from: 'lot south edge', gap: 2.0 },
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

      expect(getText(await handleCheckDesign(operations, {}))).toBe(
        'Design check passed: 0 warnings.',
      )
    })

    it('detects item_cross_floor_overlap (item vs stair/opening/light well) and marks X on view_plan', async () => {
      await handleCreateProject(operations, {
        name: 'Item CrossFloor Overlap',
        lot: { width: 5, depth: 16 },
      })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Main Ground',
        floor: 0,
        bss: { width: 'full', depth: 10.0, from: 'lot south edge', gap: 2.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Upper Hall',
        floor: 1,
        bss: { width: 'full', depth: 10.0, from: 'lot south edge', gap: 2.0 },
      })
      getText(
        await handleCreateStair(operations, {
          name: 'Main Stair',
          floor: 0,
          bss: {
            in: 'Main Ground',
            layout: 'u',
            climb: 'east',
            turn: 'north',
            width: 0.9,
            align: 'west',
            gap: 0.05,
          },
        }),
      )
      // Place kitchen counter overlapping the stair on floor 0
      getText(
        await handleCreateItem(operations, {
          name: 'Kitchen Counter',
          asset: 'kitchen',
          floor: 0,
          bss: { against: 'Main Ground / west', align: 'center' },
        }),
      )

      const checkText = getText(await handleCheckDesign(operations, {}))
      expect(checkText).toContain('[item_cross_floor_overlap]')
      expect(checkText).toContain('Item "Kitchen Counter" overlaps stair "Main Stair"')
      assertNoInternalTerminology(checkText)

      const plan0 = getText(await handleViewPlan(operations, { floor: 0 }))
      expect(plan0).toContain('X')
      expect(plan0).toContain('Conflicts:')
      expect(plan0).toContain('- X: Floor item overlaps stair / stair opening / light well')
      assertNoInternalTerminology(plan0)
    })

    it('detects stair_access_blocked at foot and head, and clears warning when a door opens the blocking wall', async () => {
      await handleCreateProject(operations, {
        name: 'Stair Access Test',
        lot: { width: 8, depth: 16 },
      })
      await handleAddFloor(operations, {})

      // Hall 0: x [-3.9, 3.9], z [-2.0, 4.0] (depth 6.0)
      await handleCreateRoom(operations, {
        name: 'Hall 0',
        floor: 0,
        bss: { width: 'full', depth: 6.0, from: 'lot south edge', gap: 4.0 },
      })
      // Hall 1: smaller room on floor 1 that ends before the stair head exit (depth 2.5 at north side)
      await handleCreateRoom(operations, {
        name: 'Upper Core',
        floor: 1,
        bss: { width: 'full', depth: 3.0, from: 'lot south edge', gap: 7.0 },
      })

      // Place straight stair flush against the south wall of Hall 0 (gap: 0.1 < 0.6 m), climbing north
      getText(
        await handleCreateStair(operations, {
          name: 'Blocked Stair',
          floor: 0,
          bss: {
            in: 'Hall 0',
            align: 'south',
            gap: 0.1,
            layout: 'straight',
            climb: 'north',
            width: 1.0,
          },
        }),
      )

      const checkBlocked = getText(await handleCheckDesign(operations, {}))
      expect(checkBlocked).toContain('[stair_access_blocked]')
      expect(checkBlocked).toContain(
        'Floor 0: Stair "Blocked Stair" entry (foot, facing south) is blocked by a wall within 0.6 m.',
      )
      expect(checkBlocked).toContain('Floor 1: Stair "Blocked Stair" exit (head, facing north)')
      assertNoInternalTerminology(checkBlocked)

      // Add a doorway on Hall 0 south wall in front of the stair foot -> clears foot wall blockage
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Hall 0 / south', align: 'center', width: 1.1, opening_kind: 'opening' },
        }),
      )
      const checkAfterDoor = getText(await handleCheckDesign(operations, { floor: 0 }))
      expect(checkAfterDoor).not.toContain('stair_access_blocked')
    })

    it('detects elevator_door_blocked, elevator_wall_collision, cross_floor_overlap, cross_floor_outside_lot, and skips disabled floors', async () => {
      await handleCreateProject(operations, {
        name: 'Elevator Check House',
        lot: { width: 8, depth: 16 },
      })
      await handleAddFloor(operations, {}) // floor 1
      await handleAddFloor(operations, {}) // floor 2

      // Floor 0 & 2 have full 6 m rooms; floor 1 has a smaller room whose west wall cuts/blocks the elevator
      await handleCreateRoom(operations, {
        name: 'Ground Lobby',
        floor: 0,
        bss: { width: 'full', depth: 6.0, from: 'lot south edge', gap: 4.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Upper Lobby',
        floor: 1,
        bss: { width: 'full', depth: 6.0, from: 'lot south edge', gap: 4.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Top Lobby',
        floor: 2,
        bss: { width: 'full', depth: 6.0, from: 'lot south edge', gap: 4.0 },
      })

      // Elevator flush against south wall (gap 0.1 < 0.6 m) with door facing south -> blocked on floor 0 & 2, skipped on floor 1
      getText(
        await handleCreateElevator(operations, {
          name: 'Blocked Lift',
          bss: {
            in: 'Ground Lobby',
            align: 'south',
            gap: 0.1,
            width: 1.5,
            depth: 1.5,
            from_floor: 0,
            to_floor: 2,
            skip_floors: [1],
            door_facing: 'south',
            shaft_style: 'glass',
          },
        }),
      )

      const check1 = getText(await handleCheckDesign(operations, {}))
      expect(check1).toContain('[elevator_door_blocked]')
      expect(check1).toContain(
        'Floor 0: Elevator "Blocked Lift" door (facing south) is blocked by a wall within 0.6 m.',
      )
      expect(check1).toContain(
        'Floor 2: Elevator "Blocked Lift" door (facing south) is blocked by a wall within 0.6 m.',
      )
      // Floor 1 is skipped so elevator_door_blocked must NOT fire on Floor 1
      expect(check1).not.toContain('Floor 1: Elevator "Blocked Lift" door')
      assertNoInternalTerminology(check1)

      // Add a door on Floor 0 south wall in front of Blocked Lift -> clears floor 0 elevator_door_blocked
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Ground Lobby / south', align: 'center', width: 1.2 },
        }),
      )
      const checkFloor0 = getText(await handleCheckDesign(operations, { floor: 0 }))
      expect(checkFloor0).not.toContain('elevator_door_blocked')

      // Light well overlapping elevator on floor 1 -> cross_floor_overlap
      getText(
        await handleCreateLightWell(operations, {
          name: 'Conflict Well',
          floor: 1,
          bss: { in: 'Upper Lobby', align: 'south', gap: 0.1, width: 1.5, depth: 1.5 },
        }),
      )
      const checkOverlap = getText(await handleCheckDesign(operations, { floor: 1 }))
      expect(checkOverlap).toContain('[cross_floor_overlap]')
      expect(checkOverlap).toContain('Elevator "Blocked Lift" overlaps light well "Conflict Well"')

      // Wall cutting across elevator on floor 1 -> elevator_wall_collision
      const floors = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      operations.createNode(
        WallNode.parse({
          parentId: floors[1]!.id,
          start: [-3.9, 3.0],
          end: [3.9, 3.0],
          thickness: 0.1,
          height: 3.3,
        }),
        floors[1]!.id,
      )
      const checkWall = getText(await handleCheckDesign(operations, { floor: 1 }))
      expect(checkWall).toContain('[elevator_wall_collision]')
      expect(checkWall).toContain('Elevator "Blocked Lift" collides with a wall')

      // Elevator extending past lot edge -> cross_floor_outside_lot
      getText(
        await handleCreateElevator(operations, {
          name: 'Outside Lift',
          bss: {
            east_of: 'Ground Lobby',
            align: 'north',
            gap: 0.5,
            width: 1.5,
            depth: 1.5,
            door_facing: 'west',
          },
        }),
      )
      const checkOutside = getText(await handleCheckDesign(operations, {}))
      expect(checkOutside).toContain('[cross_floor_outside_lot]')
      expect(checkOutside).toContain('Elevator "Outside Lift" extends')
    })

    it('allows U-stair with well_width wrapping an elevator with 0 false overlap/access warnings and renders E + arrows in view_plan', async () => {
      await handleCreateProject(operations, {
        name: 'Townhouse Core',
        lot: { width: 8, depth: 20 },
      })
      await handleAddFloor(operations, {}) // floor 1
      await handleAddFloor(operations, {}) // floor 2

      await handleCreateRoom(operations, {
        name: 'Core 0',
        floor: 0,
        bss: { width: 'full', depth: 8.0, from: 'lot south edge', gap: 4.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Core 1',
        floor: 1,
        bss: { above: 'Core 0' },
      })
      await handleCreateRoom(operations, {
        name: 'Core 2',
        floor: 2,
        bss: { above: 'Core 1' },
      })

      // U-stair centered in 8 m deep Core 0: leaves > 1.5 m clearance north and south
      // width 0.9, well_width 1.6 -> outer width 3.4 m, center well x: [-0.8, +0.8]
      getText(
        await handleCreateStair(operations, {
          name: 'Core Stair 1',
          floor: 0,
          bss: {
            in: 'Core 0',
            align: 'center',
            layout: 'u',
            climb: 'north',
            turn: 'east',
            width: 0.9,
            well_width: 1.6,
          },
        }),
      )

      // Elevator 1.5 x 1.5 m centered inside the 1.6 m well, door facing south (open end of U-stair)
      getText(
        await handleCreateElevator(operations, {
          name: 'Core Elevator',
          bss: {
            in: 'Core 0',
            align: 'center',
            width: 1.5,
            depth: 1.5,
            from_floor: 0,
            to_floor: 2,
            skip_floors: [1],
            door_facing: 'south',
            shaft_style: 'glass',
          },
        }),
      )

      // Must pass with 0 warnings: no false cross_floor_overlap with U-stair or its FloorOpeningNode on floor 1!
      const checkRes = getText(await handleCheckDesign(operations, {}))
      expect(checkRes).toBe('Design check passed: 0 warnings.')

      // Verify view_plan on floor 0, 1, 2
      const plan0 = getText(await handleViewPlan(operations, { floor: 0 }))
      assertNoInternalTerminology(plan0)
      expect(plan0).toContain('E')
      expect(plan0).toContain('S')
      expect(plan0).toContain('^')
      expect(plan0).toContain('v')
      expect(plan0).toContain('Stairs:')
      expect(plan0).toContain('well 1.6 m')
      expect(plan0).toContain('entry from south, exits south')
      expect(plan0).toContain('Elevators:')
      expect(plan0).toContain(
        '- E: Core Elevator (floors 0 -> 2, 1.5 x 1.5 m, door facing south, glass)',
      )

      const plan1 = getText(await handleViewPlan(operations, { floor: 1 }))
      assertNoInternalTerminology(plan1)
      expect(plan1).toContain('E')
      expect(plan1).toContain(
        '- E: Core Elevator (floors 0 -> 2, 1.5 x 1.5 m, door facing south, glass, skipped)',
      )

      const plan2 = getText(await handleViewPlan(operations, { floor: 2 }))
      assertNoInternalTerminology(plan2)
      expect(plan2).toContain('E')
      expect(plan2).toContain('Elevators:')
    })
  })

  describe('MCP protocol integration', () => {
    it('registers view_plan and check_design cleanly without leaking Pascal terms', async () => {
      const isolatedBridge = new SceneBridge({
        runtime: createIsolatedSceneRuntime('read-check-e2e'),
      })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const readCheckTools = listed.tools.filter((t) =>
          ['view_plan', 'check_design'].includes(t.name),
        )
        expect(readCheckTools).toHaveLength(2)
        for (const tool of readCheckTools) {
          assertNoInternalTerminology(JSON.stringify(tool))
        }

        await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E ReadCheck', lot: { width: 5, depth: 20 } },
        })
        await client.callTool({
          name: 'create_room',
          arguments: {
            name: 'Living Room',
            bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
          },
        })

        const plan = await client.callTool({ name: 'view_plan', arguments: { floor: 0 } })
        expect(plan.isError).toBeFalsy()
        const planText = (plan.content as Array<{ text: string }>)[0]!.text
        expect(planText).toContain('R1: Living Room')
        assertNoInternalTerminology(planText)

        const check = await client.callTool({ name: 'check_design', arguments: {} })
        expect(check.isError).toBeFalsy()
        expect((check.content as Array<{ text: string }>)[0]!.text).toBe(
          'Design check passed: 0 warnings.',
        )
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
