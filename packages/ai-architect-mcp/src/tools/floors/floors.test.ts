// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { getLevelElevations } from '@pascal-app/core'
import type { LevelNode, ZoneNode } from '@pascal-app/core/schema'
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
import { handleCreateProject } from '../project-lot'
import { handleAddFloor, handleListFloors, handleRemoveFloor, handleUpdateFloor } from './index'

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
    return `2026-12-01T10:00:${String(this.clockTick).padStart(2, '0')}.000Z`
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
  expect(lower).not.toContain('scene')
  expect(text).not.toMatch(/\b(level|site|bldg|zone)_[A-Za-z0-9_-]+\b/)
}

function addTestRoom(
  operations: SceneOperations,
  floorId: LevelNode['id'],
  id: string,
  name: string,
): void {
  const zone: ZoneNode = {
    id: (id.startsWith('zone_') ? id : `zone_${id}`) as ZoneNode['id'],
    object: 'node',
    type: 'zone',
    name,
    parentId: floorId,
    visible: true,
    polygon: [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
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

describe('Floor MCP tools', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('floors-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('add_floor', () => {
    it('returns no_active_project when no project is open', async () => {
      const err = parseError(await handleAddFloor(operations, {}))
      expect(err.code).toBe('no_active_project')
      expect(err.fix).toContain('create_project')
      assertNoInternalTerminology(JSON.stringify(err))
    })

    it('adds a default standard floor (3.3 m) above floor 0 and saves draft', async () => {
      await handleCreateProject(operations, {
        name: 'Nhà phố 5x20m - 3 tầng',
        lot: { width: 5, depth: 20 },
      })
      const savesBefore = store.saveCalls.length

      const text = getText(await handleAddFloor(operations, {}))
      expect(text).toBe(
        [
          'Added floor 1 ("Floor 1"): height 3.3 m, base elevation 3.6 m.',
          'Defaults used: kind = standard, height = 3.3 m, name = "Floor 1".',
          'Floors now: 0 (3.6 m), 1 (3.3 m).',
          '0 new warnings.',
        ].join('\n'),
      )
      assertNoInternalTerminology(text)

      expect(store.saveCalls).toHaveLength(savesBefore + 1)
      expect(store.saveCalls.at(-1)?.saveMode).toBe('draft')
      expect(store.saveCalls.at(-1)?.operation).toBe('add_floor')
    })

    it('rounds height to 0.05 m and accepts exact bounds 2.0 and 8.0', async () => {
      await handleCreateProject(operations, { name: 'Rounding House' })

      const text1 = getText(await handleAddFloor(operations, { height: 3.33, name: 'Floor 1' }))
      expect(text1).toContain('Added floor 1 ("Floor 1"): height 3.35 m, base elevation 3.6 m.')
      expect(text1).toContain('Defaults used: kind = standard.')

      const text2 = getText(
        await handleAddFloor(operations, { kind: 'standard', height: 2.0, name: 'Low' }),
      )
      expect(text2).toContain('Added floor 2 ("Low"): height 2.0 m, base elevation 6.95 m.')
      expect(text2).not.toContain('Defaults used:')

      const text3 = getText(
        await handleAddFloor(operations, { kind: 'standard', height: 8.0, name: 'Tall' }),
      )
      expect(text3).toContain('Added floor 3 ("Tall"): height 8.0 m, base elevation 8.95 m.')
    })

    it('adds a roof floor with metadata.aiArchitectRole = "roof" and rejects a second roof', async () => {
      await handleCreateProject(operations, { name: 'Roof House' })
      await handleAddFloor(operations, {})

      const text = getText(await handleAddFloor(operations, { kind: 'roof' }))
      expect(text).toBe(
        [
          'Added roof floor ("Roof"): height 2.8 m, base elevation 6.9 m.',
          'Defaults used: height = 2.8 m, name = "Roof".',
          'Floors now: 0 (3.6 m), 1 (3.3 m), roof (2.8 m).',
          '0 new warnings.',
        ].join('\n'),
      )
      assertNoInternalTerminology(text)

      const levels = operations.findNodes({ type: 'level' }) as LevelNode[]
      const roof = levels.find((l) => l.metadata?.aiArchitectRole === 'roof')
      expect(roof).toBeDefined()
      expect(roof?.level).toBe(2)
      expect(roof?.height).toBe(2.8)
      expect(roof?.metadata?.role).toBeUndefined()

      const err = parseError(await handleAddFloor(operations, { kind: 'roof' }))
      expect(err.code).toBe('roof_already_exists')
      expect(err.fix).toContain('update_floor')
      assertNoInternalTerminology(JSON.stringify(err))
    })

    it('inserts a standard floor under an existing roof and shifts roof up by 1', async () => {
      await handleCreateProject(operations, { name: 'Shift Roof House' })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, { kind: 'roof' })

      const text = getText(await handleAddFloor(operations, { kind: 'standard' }))
      expect(text).toContain('Added floor 2 ("Floor 2"): height 3.3 m, base elevation 6.9 m.')
      expect(text).toContain('Floors now: 0 (3.6 m), 1 (3.3 m), 2 (3.3 m), roof (2.8 m).')

      const levels = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      expect(levels.map((l) => l.level)).toEqual([0, 1, 2, 3])
      expect(levels[2]?.metadata?.aiArchitectRole).toBeUndefined()
      expect(levels[3]?.metadata?.aiArchitectRole).toBe('roof')

      const elevations = getLevelElevations(operations.getNodes())
      expect(Number(elevations.get(levels[3]!.id)!.baseY.toFixed(2))).toBe(10.2)
    })

    it('rejects out-of-range heights and invalid names without mutating floors', async () => {
      await handleCreateProject(operations, { name: 'Validation House' })
      const savesBefore = store.saveCalls.length

      const tooLow = parseError(await handleAddFloor(operations, { height: 1.99 }))
      expect(tooLow.code).toBe('invalid_height')
      assertNoInternalTerminology(JSON.stringify(tooLow))

      const tooHigh = parseError(await handleAddFloor(operations, { height: 8.01 }))
      expect(tooHigh.code).toBe('invalid_height')

      const nanErr = parseError(await handleAddFloor(operations, { height: Number.NaN }))
      expect(nanErr.code).toBe('invalid_height')

      const emptyName = parseError(await handleAddFloor(operations, { name: '   ' }))
      expect(emptyName.code).toBe('invalid_name')

      const longName = parseError(await handleAddFloor(operations, { name: 'A'.repeat(121) }))
      expect(longName.code).toBe('invalid_name')

      expect(operations.findNodes({ type: 'level' })).toHaveLength(1)
      expect(store.saveCalls).toHaveLength(savesBefore)

      // Exact 120 chars after trim is accepted
      const ok = getText(await handleAddFloor(operations, { name: `  ${'A'.repeat(120)}  ` }))
      expect(ok).toContain(`"${'A'.repeat(120)}"`)
    })
  })

  describe('update_floor', () => {
    it('returns no_active_project when no project is open', async () => {
      const err = parseError(await handleUpdateFloor(operations, { floor: 0, height: 5.2 }))
      expect(err.code).toBe('no_active_project')
    })

    it('updates floor 0 height for mezzanine and shifts upper floor elevations', async () => {
      await handleCreateProject(operations, { name: 'Mezzanine House' })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, { kind: 'roof' })
      const savesBefore = store.saveCalls.length

      const text = getText(await handleUpdateFloor(operations, { floor: 0, height: 5.2 }))
      expect(text).toBe(
        [
          'Updated floor 0 ("Ground floor"): height 5.2 m, base elevation 0.0 m.',
          'Floors now: 0 (5.2 m), 1 (3.3 m), roof (2.8 m).',
          '0 new warnings.',
        ].join('\n'),
      )
      assertNoInternalTerminology(text)

      expect(store.saveCalls).toHaveLength(savesBefore + 1)
      expect(store.saveCalls.at(-1)?.operation).toBe('update_floor')

      const levels = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      const elevations = getLevelElevations(operations.getNodes())
      expect(Number(elevations.get(levels[1]!.id)!.baseY.toFixed(2))).toBe(5.2)
      expect(Number(elevations.get(levels[2]!.id)!.baseY.toFixed(2))).toBe(8.5)
    })

    it('updates name and rounds height on standard and roof floors', async () => {
      await handleCreateProject(operations, { name: 'Rename House' })
      await handleAddFloor(operations, { kind: 'roof' })

      const roofUpdate = getText(
        await handleUpdateFloor(operations, {
          floor: 'roof',
          height: 3.02,
          name: 'Terrace & Altar',
        }),
      )
      expect(roofUpdate).toContain(
        'Updated roof floor ("Terrace & Altar"): height 3.0 m, base elevation 3.6 m.',
      )
      expect(roofUpdate).toContain('Floors now: 0 (3.6 m), roof (3.0 m).')

      // Roof metadata preserved
      const levels = operations.findNodes({ type: 'level' }) as LevelNode[]
      const roof = levels.find((l) => l.metadata?.aiArchitectRole === 'roof')
      expect(roof?.name).toBe('Terrace & Altar')
    })

    it('returns nothing_to_update, unknown_floor, invalid_height, invalid_name', async () => {
      await handleCreateProject(operations, { name: 'Errors House' })
      await handleAddFloor(operations, {})

      const emptyErr = parseError(await handleUpdateFloor(operations, { floor: 0 }))
      expect(emptyErr.code).toBe('nothing_to_update')
      assertNoInternalTerminology(JSON.stringify(emptyErr))

      const unknownNum = parseError(await handleUpdateFloor(operations, { floor: 5, height: 3.0 }))
      expect(unknownNum.code).toBe('unknown_floor')
      expect(unknownNum.fix).toContain('0, 1')
      assertNoInternalTerminology(JSON.stringify(unknownNum))

      const unknownRoof = parseError(
        await handleUpdateFloor(operations, { floor: 'roof', height: 3.0 }),
      )
      expect(unknownRoof.code).toBe('unknown_floor')
      assertNoInternalTerminology(JSON.stringify(unknownRoof))

      const badHeight = parseError(await handleUpdateFloor(operations, { floor: 0, height: 1.5 }))
      expect(badHeight.code).toBe('invalid_height')

      const badName = parseError(await handleUpdateFloor(operations, { floor: 0, name: '' }))
      expect(badName.code).toBe('invalid_name')
    })

    it('rolls back update_floor when storage save fails', async () => {
      await handleCreateProject(operations, { name: 'Rollback Update' })
      store.failNextSave = true

      const err = parseError(
        await handleUpdateFloor(operations, { floor: 0, height: 5.0, name: 'Tall Ground' }),
      )
      expect(err.code).toBe('storage_unavailable')

      const floor0 = operations.findNodes({ type: 'level' })[0] as LevelNode
      expect(floor0.height).toBe(3.6)
    })
  })

  describe('remove_floor', () => {
    it('returns no_active_project when no project is open', async () => {
      const err = parseError(await handleRemoveFloor(operations, { floor: 1 }))
      expect(err.code).toBe('no_active_project')
    })

    it('removes the topmost standard floor with rooms and shifts roof down by 1', async () => {
      await handleCreateProject(operations, { name: 'Remove Top Standard' })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, { kind: 'roof' })

      const levelsBefore = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      const floor2 = levelsBefore[2]!
      addTestRoom(operations, floor2.id, 'zone_1', 'Bedroom 1')
      addTestRoom(operations, floor2.id, 'zone_2', 'Bedroom 2')
      addTestRoom(operations, floor2.id, 'zone_3', 'Bath 2')

      const savesBefore = store.saveCalls.length
      const text = getText(await handleRemoveFloor(operations, { floor: 2 }))
      expect(text).toBe(
        [
          'Removed floor 2 ("Floor 2") and 3 rooms on it.',
          'Floors now: 0 (3.6 m), 1 (3.3 m), roof (2.8 m).',
          '0 new warnings.',
        ].join('\n'),
      )
      assertNoInternalTerminology(text)

      expect(store.saveCalls).toHaveLength(savesBefore + 1)
      expect(store.saveCalls.at(-1)?.operation).toBe('remove_floor')

      // Rooms on deleted floor were removed
      expect(operations.findNodes({ type: 'zone' })).toHaveLength(0)

      // Roof level index decremented from 3 to 2 so indices stay contiguous
      const levelsAfter = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      expect(levelsAfter.map((l) => l.level)).toEqual([0, 1, 2])
      expect(levelsAfter[2]?.metadata?.aiArchitectRole).toBe('roof')

      // Re-adding a standard floor now reuses floor 2 and shifts roof back to 3
      const reAdded = getText(await handleAddFloor(operations, {}))
      expect(reAdded).toContain('Added floor 2 ("Floor 2")')
      expect(reAdded).toContain('Floors now: 0 (3.6 m), 1 (3.3 m), 2 (3.3 m), roof (2.8 m).')
    })

    it('removes roof floor with 1 room on it without shifting standard floors', async () => {
      await handleCreateProject(operations, { name: 'Remove Roof' })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, { kind: 'roof' })

      const roof = (operations.findNodes({ type: 'level' }) as LevelNode[]).find(
        (l) => l.metadata?.aiArchitectRole === 'roof',
      )!
      addTestRoom(operations, roof.id, 'zone_altar', 'Altar Room')

      const text = getText(await handleRemoveFloor(operations, { floor: 'roof' }))
      expect(text).toBe(
        [
          'Removed roof floor ("Roof") and 1 room on it.',
          'Floors now: 0 (3.6 m), 1 (3.3 m).',
          '0 new warnings.',
        ].join('\n'),
      )
      assertNoInternalTerminology(text)
      expect(operations.findNodes({ type: 'level' })).toHaveLength(2)
    })

    it('rejects removing ground floor, middle floor, or unknown floor', async () => {
      await handleCreateProject(operations, { name: 'Safety Rules' })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, { kind: 'roof' })

      const groundErr = parseError(await handleRemoveFloor(operations, { floor: 0 }))
      expect(groundErr.code).toBe('cannot_remove_ground_floor')
      expect(groundErr.fix).toContain('update_floor')
      assertNoInternalTerminology(JSON.stringify(groundErr))

      const middleErr = parseError(await handleRemoveFloor(operations, { floor: 1 }))
      expect(middleErr.code).toBe('cannot_remove_middle_floor')
      expect(middleErr.fix).toContain('2')
      assertNoInternalTerminology(JSON.stringify(middleErr))

      const unknownErr = parseError(await handleRemoveFloor(operations, { floor: 9 }))
      expect(unknownErr.code).toBe('unknown_floor')
      expect(unknownErr.fix).toContain('0, 1, 2, "roof"')
      assertNoInternalTerminology(JSON.stringify(unknownErr))

      expect(operations.findNodes({ type: 'level' })).toHaveLength(4)
    })

    it('rolls back remove_floor when storage save fails', async () => {
      await handleCreateProject(operations, { name: 'Rollback Remove' })
      await handleAddFloor(operations, {})
      const floor1 = (operations.findNodes({ type: 'level' }) as LevelNode[]).find(
        (l) => l.level === 1,
      )!
      addTestRoom(operations, floor1.id, 'zone_keep', 'Kept Room')
      store.failNextSave = true

      const err = parseError(await handleRemoveFloor(operations, { floor: 1 }))
      expect(err.code).toBe('storage_unavailable')

      expect(operations.findNodes({ type: 'level' })).toHaveLength(2)
      expect(operations.findNodes({ type: 'zone' })).toHaveLength(1)
    })
  })

  describe('list_floors', () => {
    it('returns no_active_project when no project is open', async () => {
      const err = parseError(await handleListFloors(operations))
      expect(err.code).toBe('no_active_project')
    })

    it('lists all floors bottom-to-top with elevations, room counts, total height, and does not save', async () => {
      await handleCreateProject(operations, { name: 'Nhà phố 5x20m - 3 tầng' })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, { kind: 'roof' })

      const levels = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      addTestRoom(operations, levels[0]!.id, 'z0_1', 'Garage')
      addTestRoom(operations, levels[0]!.id, 'z0_2', 'Living')
      addTestRoom(operations, levels[0]!.id, 'z0_3', 'Kitchen')
      addTestRoom(operations, levels[1]!.id, 'z1_1', 'Bedroom 1')
      addTestRoom(operations, levels[1]!.id, 'z1_2', 'Bedroom 2')
      addTestRoom(operations, levels[2]!.id, 'z2_1', 'Altar Room')

      const savesBefore = store.saveCalls.length
      const text = getText(await handleListFloors(operations))
      expect(text).toBe(
        [
          '3 floors in "Nhà phố 5x20m - 3 tầng":',
          '- floor 0 ("Ground floor"): height 3.6 m, base elevation 0.0 m, 3 rooms',
          '- floor 1 ("Floor 1"): height 3.3 m, base elevation 3.6 m, 2 rooms',
          '- roof ("Roof"): height 2.8 m, base elevation 6.9 m, 1 room',
          'Total building height: 9.7 m.',
        ].join('\n'),
      )
      assertNoInternalTerminology(text)
      expect(store.saveCalls).toHaveLength(savesBefore)
    })
  })

  describe('MCP protocol integration', () => {
    it('registers all 4 floor tools without leaking Pascal terms and works end-to-end', async () => {
      const isolatedBridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('floors-e2e') })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const floorTools = listed.tools.filter((t) =>
          ['add_floor', 'update_floor', 'remove_floor', 'list_floors'].includes(t.name),
        )
        expect(floorTools).toHaveLength(4)
        for (const tool of floorTools) {
          assertNoInternalTerminology(JSON.stringify(tool))
        }

        await client.callTool({ name: 'create_project', arguments: { name: 'E2E Floors' } })

        const added = await client.callTool({ name: 'add_floor', arguments: { height: 3.4 } })
        expect(added.isError).toBeFalsy()

        const updated = await client.callTool({
          name: 'update_floor',
          arguments: { floor: 0, height: 5.2 },
        })
        expect(updated.isError).toBeFalsy()

        const listedFloors = await client.callTool({ name: 'list_floors', arguments: {} })
        expect(listedFloors.isError).toBeFalsy()
        const listText = (listedFloors.content as Array<{ text: string }>)[0]!.text
        expect(listText).toContain('Total building height: 8.6 m.')

        const badInput = await client.callTool({
          name: 'update_floor',
          arguments: { floor: 1.5, height: 3.3 },
        })
        expect(badInput.isError).toBe(true)
        const parsedErr = JSON.parse(
          (badInput.content as Array<{ text: string }>)[0]!.text,
        ) as ToolErrorPayload
        expect(parsedErr.code).toBe('invalid_input')

        const removed = await client.callTool({
          name: 'remove_floor',
          arguments: { floor: 1 },
        })
        expect(removed.isError).toBeFalsy()
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
