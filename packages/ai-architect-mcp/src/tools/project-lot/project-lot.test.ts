// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { LevelNode, SiteNode, ZoneNode } from '@pascal-app/core/schema'
import { createSceneOperations, SceneBridge, type SceneOperations } from '@pascal-app/mcp'
import type {
  ProjectCreateOptions,
  ProjectStatus,
  SceneDeleteResult,
  SceneEvent,
  SceneEventAppendOptions,
  SceneListOptions,
  SceneMeta,
  SceneSaveOptions,
  SceneStore,
  SceneWithGraph,
} from '@pascal-app/mcp/storage'
import type { ToolErrorPayload, ToolResult } from '../../helpers/errors'
import { createIsolatedSceneRuntime } from '../../helpers/scene'
import { createAiArchitectMcpServer } from '../../server'
import { connectHttp } from '../../transports/http'
import { handleCreateProject, handleListProjects, handleOpenProject, handleSetLot } from './index'

/**
 * Lightweight in-memory SceneStore for unit tests that records every save call
 * (including `saveMode` and `operation`) for assertions.
 */
class MockSceneStore implements SceneStore {
  readonly backend = 'sqlite' as const
  readonly saveCalls: SceneSaveOptions[] = []
  readonly eventCalls: SceneEventAppendOptions[] = []
  private readonly scenes = new Map<string, SceneWithGraph>()
  private readonly projects = new Map<
    string,
    { id: string; name: string; createdAt: string; updatedAt: string }
  >()
  private counter = 0
  private clockTick = 0
  supportCreateProject = true
  failNextSave = false
  failNextList = false

  get createProject(): ((opts: ProjectCreateOptions) => Promise<ProjectStatus>) | undefined {
    if (!this.supportCreateProject) return undefined
    return async (opts: ProjectCreateOptions): Promise<ProjectStatus> => {
      const id = opts.id ?? `proj_${++this.counter}`
      const now = this.nextTimestamp()
      this.projects.set(id, { id, name: opts.name, createdAt: now, updatedAt: now })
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
    if (!rec) return null
    return { ...rec, graph: JSON.parse(JSON.stringify(rec.graph)) }
  }

  async list(opts?: SceneListOptions): Promise<SceneMeta[]> {
    if (this.failNextList) {
      this.failNextList = false
      throw new Error('database read failed')
    }
    const items = Array.from(this.scenes.values())
      .map(({ graph: _graph, ...meta }) => meta)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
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
    rec.updatedAt = this.nextTimestamp()
    const { graph: _graph, ...meta } = rec
    return meta
  }

  async appendSceneEvent(opts: SceneEventAppendOptions): Promise<SceneEvent> {
    this.eventCalls.push(opts)
    return {
      eventId: this.eventCalls.length,
      sceneId: opts.sceneId,
      version: opts.version,
      kind: opts.kind,
      createdAt: this.nextTimestamp(),
      graph: opts.graph,
    }
  }

  corruptStoredGraph(id: string): void {
    const rec = this.scenes.get(id)
    if (!rec) return
    // Corrupt nodes shape so SceneBridge.loadJSON throws.
    rec.graph = { nodes: null as unknown as Record<string, never>, rootNodeIds: [] }
  }

  private nextTimestamp(): string {
    this.clockTick++
    const sec = String(this.clockTick).padStart(2, '0')
    return `2026-11-30T10:00:${sec}.000Z`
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

describe('Project & Lot MCP tools', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge()
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('create_project', () => {
    it('creates a project without lot, sets floor 0 height to 3.6 m, and auto-saves draft', async () => {
      const result = await handleCreateProject(operations, {
        name: 'Nhà phố 5x20m - 3 tầng',
      })
      const text = getText(result)

      expect(text).toContain('Created project "Nhà phố 5x20m - 3 tầng".')
      expect(text).toContain('View URL: https://example.com/projects/proj_1')
      expect(text).toContain(
        'Lot: not set yet (using default 30.0 x 30.0 m placeholder). Call set_lot next.',
      )
      expect(text).toContain('Floor 0 ready (height 3.6 m).')

      // Floor 0 height updated to 3.6 m
      const levels = operations.findNodes({ type: 'level' }) as LevelNode[]
      const floor0 = levels.find((l) => l.level === 0)
      expect(floor0?.height).toBe(3.6)

      // Auto-saved as draft and emitted live scene event
      expect(store.saveCalls).toHaveLength(1)
      expect(store.saveCalls[0]?.saveMode).toBe('draft')
      expect(store.saveCalls[0]?.publish).toBe(false)
      expect(store.eventCalls).toHaveLength(1)
      expect(store.eventCalls[0]).toMatchObject({
        sceneId: 'proj_1',
        version: 1,
        kind: 'create_project',
      })

      // Bound as active project
      expect(operations.getActiveScene()?.name).toBe('Nhà phố 5x20m - 3 tầng')
    })

    it('creates a project with optional lot, rounds to 0.05 m, and sets SiteNode polygon', async () => {
      const result = await handleCreateProject(operations, {
        name: 'Nhà phố 5x20m',
        lot: { width: 5.02, depth: 19.98 },
      })
      const text = getText(result)

      expect(text).toContain('Created project "Nhà phố 5x20m".')
      expect(text).toContain('Lot: 5.0 x 20.0 m (100.0 m²), front edge: lot south edge.')
      expect(text).toContain(
        'Usable interior footprint: 4.8 x 19.8 m (0.1 m perimeter wall inset on each side).',
      )
      expect(text).toContain('Floor 0 ready (height 3.6 m).')
      expect(text).toContain('0 new warnings.')

      const site = operations.findNodes({ type: 'site' })[0] as SiteNode
      expect(site.frontEdge).toBe(2)
      expect(site.northRotation).toBe(0)
      expect(site.polygon?.points).toEqual([
        [-2.5, -10],
        [2.5, -10],
        [2.5, 10],
        [-2.5, 10],
      ])
    })

    it('resets scene when creating a second project in the same session', async () => {
      await handleCreateProject(operations, {
        name: 'Project A',
        lot: { width: 6, depth: 18 },
      })

      const resultB = await handleCreateProject(operations, { name: 'Project B' })
      expect(getText(resultB)).toContain('Created project "Project B".')

      // Project B should have fresh default 30x30 placeholder, not Project A's 6x18 lot
      const site = operations.findNodes({ type: 'site' })[0] as SiteNode
      expect(site.polygon?.points).toEqual([
        [-15, -15],
        [15, -15],
        [15, 15],
        [-15, 15],
      ])
    })

    it('rejects empty or too-long project names with invalid_name', async () => {
      const emptyErr = parseError(await handleCreateProject(operations, { name: '   ' }))
      expect(emptyErr.code).toBe('invalid_name')
      expect(emptyErr.fix).toBeTruthy()

      const longErr = parseError(await handleCreateProject(operations, { name: 'A'.repeat(201) }))
      expect(longErr.code).toBe('invalid_name')
      expect(store.saveCalls).toHaveLength(0)
    })

    it('rejects invalid lot dimensions before creating any project', async () => {
      const err = parseError(
        await handleCreateProject(operations, {
          name: 'Bad Lot',
          lot: { width: 1.5, depth: 20 },
        }),
      )
      expect(err.code).toBe('invalid_lot_size')
      expect(err.fix).toContain('2.0')
      expect(err.fix).toContain('200.0')
      expect(store.saveCalls).toHaveLength(0)
      expect(operations.getActiveScene()).toBeNull()
    })

    it('returns storage_unavailable when store does not support createProject', async () => {
      store.supportCreateProject = false
      const err = parseError(await handleCreateProject(operations, { name: 'Test' }))
      expect(err.code).toBe('storage_unavailable')
    })
  })

  describe('list_projects', () => {
    it('returns helpful message when no projects exist', async () => {
      const text = getText(await handleListProjects(operations))
      expect(text).toBe('No projects found. Call create_project to start a new one.')
    })

    it('lists projects, marks active one, respects limit, and hides internal Pascal fields', async () => {
      await handleCreateProject(operations, { name: 'Nhà ống 4x16m' })
      await handleCreateProject(operations, { name: 'Nhà phố 5x20m - 3 tầng' })

      const text = getText(await handleListProjects(operations))
      expect(text).toContain('Found 2 projects:')
      expect(text).toContain('"Nhà phố 5x20m - 3 tầng" (active) — updated 2026-11-30')
      expect(text).toContain('"Nhà ống 4x16m" — updated 2026-11-30')

      // Must never leak Pascal internals
      expect(text).not.toContain('graphHash')
      expect(text).not.toContain('sizeBytes')
      expect(text).not.toContain('nodeCount')
      expect(text.toLowerCase()).not.toContain('scene')

      // Respects limit
      const limited = getText(await handleListProjects(operations, { limit: 1 }))
      expect(limited).toContain('Found 1 project:')
      expect(limited).not.toContain('Nhà ống 4x16m')
    })

    it('rejects invalid limit values', async () => {
      const err = parseError(await handleListProjects(operations, { limit: 0 }))
      expect(err.code).toBe('invalid_limit')
      const errOver = parseError(await handleListProjects(operations, { limit: 101 }))
      expect(errOver.code).toBe('invalid_limit')
    })
  })

  describe('open_project', () => {
    it('opens a project by case-insensitive name and returns lot/floor/room summary', async () => {
      await handleCreateProject(operations, {
        name: 'Nhà phố 5x20m - 3 tầng',
        lot: { width: 5, depth: 20 },
      })

      // Add a room (ZoneNode) on floor 0 to verify room count
      const floor0 = operations.findNodes({ type: 'level' })[0] as LevelNode
      const zone: ZoneNode = {
        id: 'zone_living' as ZoneNode['id'],
        object: 'node',
        type: 'zone',
        name: 'Living Room',
        parentId: floor0.id,
        visible: true,
        polygon: [
          [-2.4, 2],
          [2.4, 2],
          [2.4, 8],
          [-2.4, 8],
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
        ceilingHeight: 3.6,
        occupancy: '',
        clearDimensionPolicy: 'none',
        color: '#3b82f6',
        metadata: {},
      }
      operations.createNode(zone, floor0.id)
      // Re-save draft with the room via set_lot
      await handleSetLot(operations, { width: 5, depth: 20 })

      // Create another project so active switches away
      await handleCreateProject(operations, { name: 'Other House' })

      // Open first project using different casing
      const text = getText(await handleOpenProject(operations, { name: 'NHÀ PHỐ 5X20M - 3 TẦNG' }))
      expect(text).toContain('Opened project "Nhà phố 5x20m - 3 tầng".')
      expect(text).toContain('View URL: https://example.com/projects/proj_1')
      expect(text).toContain('Lot: 5.0 x 20.0 m (100.0 m²). Floors: 1. Rooms: 1.')
      expect(text).toContain(
        'Usable interior footprint: 4.8 x 19.8 m (0.1 m perimeter wall inset on each side).',
      )
      expect(text).toContain('Call view_plan or list_rooms to inspect the current layout.')
      expect(operations.getActiveScene()?.name).toBe('Nhà phố 5x20m - 3 tầng')
    })

    it('picks the most recently updated project when duplicate names exist', async () => {
      await handleCreateProject(operations, {
        name: 'Townhouse',
        lot: { width: 4, depth: 15 },
      })
      await handleCreateProject(operations, {
        name: 'Townhouse',
        lot: { width: 5, depth: 20 },
      })

      const text = getText(await handleOpenProject(operations, { name: 'townhouse' }))
      expect(text).toContain('Lot: 5.0 x 20.0 m (100.0 m²).')
      expect(text).toContain(
        'Found 2 projects with this name; opened the most recently updated one.',
      )
    })

    it('returns unknown_name with closest project suggestions when name not found', async () => {
      await handleCreateProject(operations, { name: 'Bedroom Villa' })
      await handleCreateProject(operations, { name: 'Townhouse 5x20' })

      const err = parseError(await handleOpenProject(operations, { name: 'Townhose 5x20' }))
      expect(err.code).toBe('unknown_name')
      expect(err.message).toContain('Townhose 5x20')
      expect(err.fix).toContain('"Townhouse 5x20"')
    })

    it('returns load_failed and preserves previous active project on corrupt graph', async () => {
      await handleCreateProject(operations, {
        name: 'Good Project',
        lot: { width: 5, depth: 20 },
      })
      await handleCreateProject(operations, { name: 'Corrupt Project' })
      const corruptId = operations.getActiveScene()!.id
      store.corruptStoredGraph(corruptId)

      // Switch back to Good Project
      await handleOpenProject(operations, { name: 'Good Project' })
      expect(operations.getActiveScene()?.name).toBe('Good Project')

      // Attempt to open Corrupt Project
      const err = parseError(await handleOpenProject(operations, { name: 'Corrupt Project' }))
      expect(err.code).toBe('load_failed')
      expect(operations.getActiveScene()?.name).toBe('Good Project')
    })
  })

  describe('set_lot', () => {
    it('returns no_active_project when no project is open', async () => {
      const err = parseError(await handleSetLot(operations, { width: 5, depth: 20 }))
      expect(err.code).toBe('no_active_project')
      expect(err.fix).toContain('create_project')
      expect(err.fix).toContain('open_project')
    })

    it('sets rectangular lot centered at origin with south frontEdge, rounds to 0.05 m, and saves draft', async () => {
      await handleCreateProject(operations, { name: 'My House' })
      const savesBefore = store.saveCalls.length

      const text = getText(await handleSetLot(operations, { width: 5.03, depth: 19.97 }))
      expect(text).toContain('Set lot to 5.05 x 19.95 m (100.75 m²).')
      expect(text).toContain(
        'Front edge: lot south edge. Defaults applied: frontEdge = south, northRotation = 0.',
      )
      expect(text).not.toContain('Usable interior width')
      expect(text).toContain(
        'Usable interior footprint: 4.85 x 19.75 m (0.1 m perimeter wall inset on each side).',
      )
      expect(text).toContain('0 new warnings.')

      const site = operations.findNodes({ type: 'site' })[0] as SiteNode
      expect(site.frontEdge).toBe(2)
      expect(site.northRotation).toBe(0)
      expect(site.polygon?.points).toEqual([
        [-2.525, -9.975],
        [2.525, -9.975],
        [2.525, 9.975],
        [-2.525, 9.975],
      ])

      // Auto-saved as draft
      expect(store.saveCalls.length).toBe(savesBefore + 1)
      expect(store.saveCalls.at(-1)?.saveMode).toBe('draft')
    })

    it('rejects out-of-range dimensions without mutating the lot', async () => {
      await handleCreateProject(operations, {
        name: 'Boundary Test',
        lot: { width: 5, depth: 20 },
      })

      const tooSmall = parseError(await handleSetLot(operations, { width: 1.99, depth: 20 }))
      expect(tooSmall.code).toBe('invalid_lot_size')

      const tooLarge = parseError(await handleSetLot(operations, { width: 5, depth: 200.01 }))
      expect(tooLarge.code).toBe('invalid_lot_size')

      // Lot remains 5 x 20
      const site = operations.findNodes({ type: 'site' })[0] as SiteNode
      expect(site.polygon?.points).toEqual([
        [-2.5, -10],
        [2.5, -10],
        [2.5, 10],
        [-2.5, 10],
      ])
    })

    it('accepts exact boundary values 2.0 and 200.0', async () => {
      await handleCreateProject(operations, { name: 'Edge Bounds' })
      const text = getText(await handleSetLot(operations, { width: 2.0, depth: 200.0 }))
      expect(text).toContain('Set lot to 2.0 x 200.0 m (400.0 m²).')
    })

    it('counts geometric warnings when shrinking lot causes existing rooms to extend outside', async () => {
      await handleCreateProject(operations, {
        name: 'Shrink Test',
        lot: { width: 6, depth: 20 },
      })
      const floor0 = operations.findNodes({ type: 'level' })[0] as LevelNode

      const makeRoom = (id: string, name: string, minX: number, maxX: number): ZoneNode => ({
        id: id as ZoneNode['id'],
        object: 'node',
        type: 'zone',
        name,
        parentId: floor0.id,
        visible: true,
        polygon: [
          [minX, -2],
          [maxX, -2],
          [maxX, 2],
          [minX, 2],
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
        ceilingHeight: 3.6,
        occupancy: '',
        clearDimensionPolicy: 'none',
        color: '#3b82f6',
        metadata: {},
      })

      operations.createNode(makeRoom('zone_r1', 'Room 1', -2.8, 2.8), floor0.id)
      operations.createNode(makeRoom('zone_r2', 'Room 2', -2.9, 2.9), floor0.id)

      // Shrink lot width to 4.0 m (halfW = 2.0 m): both rooms extend beyond +-2.0 m
      const text = getText(await handleSetLot(operations, { width: 4, depth: 15 }))
      expect(text).toContain('Set lot to 4.0 x 15.0 m (60.0 m²).')
      expect(text).toContain(
        'Usable interior footprint: 3.8 x 14.8 m (0.1 m perimeter wall inset on each side).',
      )
      expect(text).toContain('2 new warnings. Call check_design to read them.')

      // Rooms are preserved
      expect(operations.findNodes({ type: 'zone' })).toHaveLength(2)
    })
  })

  describe('storage failures, session isolation, MCP protocol & HTTP CORS', () => {
    it('rolls back SiteNode and returns storage_unavailable when set_lot draft save fails', async () => {
      await handleCreateProject(operations, {
        name: 'Rollback Test',
        lot: { width: 5, depth: 20 },
      })
      store.failNextSave = true

      const err = parseError(await handleSetLot(operations, { width: 8, depth: 25 }))
      expect(err.code).toBe('storage_unavailable')
      expect(err.message).toContain('restored')

      // Lot must still be 5 x 20
      const site = operations.findNodes({ type: 'site' })[0] as SiteNode
      expect(site.polygon?.points).toEqual([
        [-2.5, -10],
        [2.5, -10],
        [2.5, 10],
        [-2.5, 10],
      ])
    })

    it('returns storage_unavailable when list_projects store read fails', async () => {
      store.failNextList = true
      const err = parseError(await handleListProjects(operations))
      expect(err.code).toBe('storage_unavailable')
    })

    it('isolates in-memory scenes across concurrent sessions via createIsolatedSceneRuntime', async () => {
      const bridgeA = new SceneBridge({ runtime: createIsolatedSceneRuntime('session-a') })
      bridgeA.loadDefault()
      const opsA = createSceneOperations({ bridge: bridgeA, store })

      const bridgeB = new SceneBridge({ runtime: createIsolatedSceneRuntime('session-b') })
      bridgeB.loadDefault()
      const opsB = createSceneOperations({ bridge: bridgeB, store })

      await handleCreateProject(opsA, { name: 'House A', lot: { width: 5, depth: 20 } })
      await handleCreateProject(opsB, { name: 'House B', lot: { width: 8, depth: 30 } })

      const siteA = opsA.findNodes({ type: 'site' })[0] as SiteNode
      const siteB = opsB.findNodes({ type: 'site' })[0] as SiteNode
      expect(siteA.polygon?.points).toEqual([
        [-2.5, -10],
        [2.5, -10],
        [2.5, 10],
        [-2.5, 10],
      ])
      expect(siteB.polygon?.points).toEqual([
        [-4, -15],
        [4, -15],
        [4, 15],
        [-4, 15],
      ])
    })

    it('registers all 4 tools over MCP protocol and formats invalid_input errors', async () => {
      const isolatedBridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('mcp-e2e') })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const names = listed.tools.map((t) => t.name).sort()
        expect(names).toEqual(
          expect.arrayContaining(['create_project', 'list_projects', 'open_project', 'set_lot']),
        )

        const created = await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E House', lot: { width: 5, depth: 20 } },
        })
        expect(created.isError).toBeFalsy()

        const badInput = await client.callTool({
          name: 'set_lot',
          arguments: { width: 'five', depth: 20 },
        })
        expect(badInput.isError).toBe(true)
        const content = badInput.content as Array<{ type: string; text: string }>
        const parsed = JSON.parse(content[0]!.text) as ToolErrorPayload
        expect(parsed.code).toBe('invalid_input')
        expect(parsed.fix).toContain('set_lot')
      } finally {
        await client.close()
        await server.close()
      }
    })

    it('blocks non-loopback CORS origins on HTTP transport', async () => {
      const handle = await connectHttp(() => {
        const b = new SceneBridge({ runtime: createIsolatedSceneRuntime('http-cors') })
        b.loadDefault()
        return createAiArchitectMcpServer({ bridge: b, store })
      }, 0)

      try {
        const evilRes = await fetch(`http://${handle.host}:${handle.port}/health`, {
          headers: { Origin: 'https://evil.example.com' },
        })
        expect(evilRes.status).toBe(403)

        const okRes = await fetch(`http://${handle.host}:${handle.port}/health`, {
          headers: { Origin: 'http://localhost:3000' },
        })
        expect(okRes.status).toBe(200)
        expect(okRes.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
      } finally {
        await handle.close()
      }
    })
  })
})
