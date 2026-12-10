// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { AnyNodeId, DoorNode, WallNode, WindowNode } from '@pascal-app/core/schema'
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
import { handleCreateProject } from '../project-lot'
import { handleCreateRoom, handleUpdateRoom } from '../rooms'
import { DoorTypeSchema, WindowTypeSchema } from './bss'
import {
  handleCreateOpening,
  handleListOpenings,
  handleRemoveOpening,
  handleUpdateOpening,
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
      throw new Error('disk full')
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
    return `2026-12-05T10:00:${String(this.clockTick).padStart(2, '0')}.000Z`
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
  expect(text).not.toMatch(/\b(level|site|bldg|zone|wall|door|window|slab|ceil)_[A-Za-z0-9_-]+\b/)
}

describe('Opening MCP tools (Group 4)', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('openings-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('create_opening', () => {
    it('returns no_active_project when no project is open', async () => {
      const res = await handleCreateOpening(operations, {
        kind: 'door',
        bss: { on: 'Living Room / south' },
      })
      expect(parseError(res).code).toBe('no_active_project')
    })

    it('creates doors and windows with defaults, rounds to 0.05 m, and saves draft', async () => {
      await handleCreateProject(operations, { name: 'Nhà phố 5x20', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })

      const savesBefore = store.saveCalls.length
      const doorText = getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'living room / SOUTH' },
        }),
      )
      assertNoInternalTerminology(doorText)
      expect(doorText).toContain(
        'Created door "Living Room / south door 1" on Living Room / south wall: 0.9 x 2.2 m (hinged), centered.',
      )
      expect(doorText).toContain(
        'BSS: {"on":"Living Room / south","width":0.9,"height":2.2,"type":"hinged","align":"center"}',
      )
      expect(doorText).toContain(
        'Defaults used: width = 0.9 m, height = 2.2 m, type = hinged, align = center.',
      )
      expect(doorText).toContain('0 new warnings.')
      expect(store.saveCalls).toHaveLength(savesBefore + 1)
      expect(store.saveCalls.at(-1)?.saveMode).toBe('draft')

      const winText = getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: {
            on: 'Living Room / west',
            width: 1.23,
            type: 'casement',
            align: 'north',
          },
        }),
      )
      assertNoInternalTerminology(winText)
      expect(winText).toContain(
        'Created window "Living Room / west window 1" on Living Room / west wall: 1.25 x 1.4 m (casement), sill 0.9 m, aligned north (offset 0.2 m).',
      )
      expect(winText).toContain('Defaults used: height = 1.4 m, sill = 0.9 m, offset = 0.2 m.')

      const doors = operations.findNodes({ type: 'door' }) as DoorNode[]
      const windows = operations.findNodes({ type: 'window' }) as WindowNode[]
      expect(doors).toHaveLength(1)
      expect(windows).toHaveLength(1)
      expect(doors[0]!.width).toBe(0.9)
      expect(doors[0]!.height).toBe(2.2)
      expect(windows[0]!.width).toBe(1.25)
      expect(windows[0]!.height).toBe(1.4)
      expect(windows[0]!.position[1] - windows[0]!.height / 2).toBeCloseTo(0.9, 4)
    })

    it('supports all DoorType and WindowType variants plus opening_kind: "opening", swing, and hinge', async () => {
      await handleCreateProject(operations, { name: 'Types House', lot: { width: 10, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Hall',
        bss: { width: 'full', depth: 8.0, from: 'lot south edge', gap: 2.0 },
      })

      for (const doorType of DoorTypeSchema.options) {
        const res = await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Hall / south', type: doorType, width: 1.2, height: 2.2 },
        })
        const text = getText(res)
        expect(text).toContain(`(${doorType})`)
        await handleRemoveOpening(operations, { name: 'Hall / south door 1' })
      }

      for (const winType of WindowTypeSchema.options) {
        const res = await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Hall / east', type: winType, width: 1.0, height: 1.2 },
        })
        const text = getText(res)
        expect(text).toContain(`(${winType})`)
        await handleRemoveOpening(operations, { name: 'Hall / east window 1' })
      }

      const openPassage = getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: {
            on: 'Hall / north',
            width: 1.8,
            height: 2.4,
            opening_kind: 'opening',
            swing: 'outward',
            hinge: 'right',
          },
        }),
      )
      expect(openPassage).toContain('(opening)')
      const doorNode = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!
      expect(doorNode.openingKind).toBe('opening')
      expect(doorNode.swingDirection).toBe('outward')
      expect(doorNode.hingesSide).toBe('right')
    })

    it('supports align/offset positioning, shared walls, merged walls, and smallest unused index', async () => {
      await handleCreateProject(operations, { name: 'Shared House', lot: { width: 6, depth: 20 } })
      // Living Room: x [-2.8..2.8] (5.6m), z [2..7] (5m)
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })
      // Kitchen north of Living Room: x [-2.8..2.8], z [-2..2] (4m)
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4.0, north_of: 'Living Room' },
      })

      // Place door on shared wall via Living Room / north, aligned west offset 0.5
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / north', width: 1.0, align: 'west', offset: 0.5 },
        }),
      )
      // Place window on the same shared wall via Kitchen / south, aligned east offset 0.5
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Kitchen / south', width: 1.2, align: 'east', offset: 0.5 },
        }),
      )

      // Place window on west wall (merged 9m wall covering both rooms!) for Kitchen / west centered
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Kitchen / west', width: 1.4, align: 'center' },
        }),
      )

      const door = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!
      const sharedWall = operations.getNode(door.parentId as AnyNodeId) as WallNode
      const windows = operations.findNodes({ type: 'window' }) as WindowNode[]
      const kitchenSouthWin = windows.find((w) => w.name === 'Kitchen / south window 1')!
      expect(kitchenSouthWin.parentId).toBe(sharedWall.id)

      // Verify world X positions of west-aligned door and east-aligned window on the shared wall
      const mapLocalToWorldX = (w: WallNode, lx: number) => {
        const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1])
        return w.start[0] + ((w.end[0] - w.start[0]) * lx) / len
      }
      expect(mapLocalToWorldX(sharedWall, door.position[0])).toBeCloseTo(-2.9 + 0.5 + 0.5, 3)
      expect(mapLocalToWorldX(sharedWall, kitchenSouthWin.position[0])).toBeCloseTo(
        2.9 - 0.5 - 0.6,
        3,
      )

      // Verify Kitchen / west window sits at Kitchen's center Z = (-2 + 2)/2 = 0
      const kitchenWestWin = windows.find((w) => w.name === 'Kitchen / west window 1')!
      const westWall = operations.getNode(kitchenWestWin.parentId as AnyNodeId) as WallNode
      const westLen = Math.hypot(
        westWall.end[0] - westWall.start[0],
        westWall.end[1] - westWall.start[1],
      )
      const worldZ =
        westWall.start[1] +
        ((westWall.end[1] - westWall.start[1]) * kitchenWestWin.position[0]) / westLen
      expect(worldZ).toBeCloseTo(0, 3)

      // Smallest unused integer naming: create door 1, door 2 on Living Room / south, remove door 1, recreate -> door 1
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', align: 'west', offset: 0.2 },
        }),
      )
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', align: 'east', offset: 0.2 },
        }),
      )
      getText(await handleRemoveOpening(operations, { name: 'Living Room / south door 1' }))
      const recreated = getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', align: 'west', offset: 0.3 },
        }),
      )
      expect(recreated).toContain('"Living Room / south door 1"')
    })

    it('reports warning count when creating an overlapping opening on the same wall', async () => {
      await handleCreateProject(operations, { name: 'Overlap House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Bedroom 1',
        bss: { width: 'full', depth: 4.0, from: 'lot south edge', gap: 2.0 },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Bedroom 1 / south', align: 'center' },
        }),
      )
      const second = getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Bedroom 1 / south', align: 'center' },
        }),
      )
      expect(second).toContain('1 new warning. Call check_design to read it.')
    })

    it('rejects all error conditions cleanly without exposing Pascal IDs', async () => {
      await handleCreateProject(operations, { name: 'Err House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 3.8, depth: 4.0, from: 'lot south edge', gap: 2.0, open_sides: ['north'] },
      })
      await handleCreateRoom(operations, {
        name: 'Yard',
        bss: { width: 'full', depth: 2.0, south_of: 'Living Room', outdoor: true },
      })

      // unknown_name
      const unknownErr = parseError(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Livng Room / south' },
        }),
      )
      expect(unknownErr.code).toBe('unknown_name')
      expect(unknownErr.fix).toContain('Living Room')

      // invalid_direction
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / left' },
          }),
        ).code,
      ).toBe('invalid_direction')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', align: 'right' },
          }),
        ).code,
      ).toBe('invalid_direction')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', front_offset: 1 },
          }),
        ).code,
      ).toBe('invalid_direction')

      // wall_not_found (open_sides & outdoor)
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / north' },
          }),
        ).code,
      ).toBe('wall_not_found')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Yard / east' },
          }),
        ).code,
      ).toBe('wall_not_found')

      // invalid_size
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', width: 0.2 },
          }),
        ).code,
      ).toBe('invalid_size')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'window',
            bss: { on: 'Living Room / south', sill: -0.1 },
          }),
        ).code,
      ).toBe('invalid_size')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', height: 4.5 },
          }),
        ).code,
      ).toBe('invalid_size')

      // invalid_type
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', type: 'casement' },
          }),
        ).code,
      ).toBe('invalid_type')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'window',
            bss: { on: 'Living Room / south', type: 'hinged' },
          }),
        ).code,
      ).toBe('invalid_type')

      // invalid_parameter
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', sill: 0.9 },
          }),
        ).code,
      ).toBe('invalid_parameter')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'window',
            bss: { on: 'Living Room / south', swing: 'outward' },
          }),
        ).code,
      ).toBe('invalid_parameter')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', align: 'north' },
          }),
        ).code,
      ).toBe('invalid_parameter')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', unknown_key: 123 },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // wall_too_short
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', width: 4.5 },
          }),
        ).code,
      ).toBe('wall_too_short')

      // invalid_placement
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room south' },
          }),
        ).code,
      ).toBe('invalid_placement')
      expect(
        parseError(
          await handleCreateOpening(operations, {
            kind: 'door',
            bss: { on: 'Living Room / south', align: 'west', offset: -0.2 },
          }),
        ).code,
      ).toBe('invalid_placement')
    })
  })

  describe('update_opening', () => {
    it('replaces full BSS (PUT), updates in-place, switches shared-wall side, and moves across walls in 1 history step', async () => {
      await handleCreateProject(operations, { name: 'Update House', lot: { width: 6, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Living Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 2.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Kitchen',
        bss: { width: 'full', depth: 4.0, north_of: 'Living Room' },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: {
            on: 'Living Room / south',
            width: 0.9,
            height: 2.2,
            align: 'west',
            offset: 0.4,
          },
        }),
      )

      const originalDoor = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!

      // PUT replacement: drop offset/west align, switch to double door centered
      const updatedSameWall = getText(
        await handleUpdateOpening(operations, {
          name: 'living room / south door 1',
          bss: {
            on: 'Living Room / south',
            width: 1.8,
            height: 2.2,
            type: 'double',
            align: 'center',
          },
        }),
      )
      expect(updatedSameWall).toContain(
        'Updated "Living Room / south door 1": 1.8 x 2.2 m (double), centered.',
      )
      expect(updatedSameWall).toContain(
        'BSS: {"on":"Living Room / south","width":1.8,"height":2.2,"type":"double","align":"center"}',
      )

      const afterSameWall = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!
      expect(afterSameWall.id).toBe(originalDoor.id)
      expect(afterSameWall.doorType).toBe('double')
      expect(afterSameWall.width).toBe(1.8)
      expect(
        (afterSameWall.metadata?.bss as Record<string, unknown> | undefined)?.offset,
      ).toBeUndefined()

      // Move to another wall (Living Room / east) in 1 undoable step
      const historyBeforeMove = operations.getHistory().pastCount
      const movedText = getText(
        await handleUpdateOpening(operations, {
          name: 'Living Room / south door 1',
          bss: {
            on: 'Living Room / east',
            width: 0.9,
            height: 2.2,
            type: 'hinged',
            align: 'center',
          },
        }),
      )
      expect(movedText).toContain(
        'Updated "Living Room / south door 1" -> "Living Room / east door 1" on Living Room / east wall: 0.9 x 2.2 m (hinged), centered.',
      )
      expect(operations.getHistory().pastCount).toBe(historyBeforeMove + 1)
      const doorsAfterMove = operations.findNodes({ type: 'door' }) as DoorNode[]
      expect(doorsAfterMove).toHaveLength(1)
      expect(doorsAfterMove[0]!.name).toBe('Living Room / east door 1')

      // Undo restores original opening on south wall cleanly
      operations.undo()
      const doorsAfterUndo = operations.findNodes({ type: 'door' }) as DoorNode[]
      expect(doorsAfterUndo).toHaveLength(1)
      expect(doorsAfterUndo[0]!.name).toBe('Living Room / south door 1')
      operations.redo()

      // Move onto shared wall using Living Room / north, then re-target to Kitchen / south on the SAME wall
      getText(
        await handleUpdateOpening(operations, {
          name: 'Living Room / east door 1',
          bss: { on: 'Living Room / north', width: 0.9, height: 2.2 },
        }),
      )
      const sharedWallId = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!.parentId!
      const switchedSharedSide = getText(
        await handleUpdateOpening(operations, {
          name: 'Living Room / north door 1',
          bss: { on: 'Kitchen / south', width: 1.0, height: 2.2, type: 'sliding' },
        }),
      )
      expect(switchedSharedSide).toContain(
        'Updated "Living Room / north door 1" -> "Kitchen / south door 1"',
      )
      const doorFinal = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!
      expect(doorFinal.parentId).toBe(sharedWallId)
      expect(doorFinal.doorType).toBe('sliding')
    })
  })

  describe('remove_opening & list_openings', () => {
    it('lists openings ordered by floor then name, filters by floor/room/kind, and falls back to live 3D geometry', async () => {
      await handleCreateProject(operations, { name: 'List House', lot: { width: 5, depth: 20 } })
      await handleAddFloor(operations, {})

      const emptyList = getText(await handleListOpenings(operations, {}))
      expect(emptyList).toBe('No openings found. Call create_opening to add one.')

      await handleCreateRoom(operations, {
        name: 'Living Room',
        floor: 0,
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
      })
      await handleCreateRoom(operations, {
        name: 'Bedroom 1',
        floor: 1,
        bss: { width: 'full', depth: 5.0, above: 'Living Room' },
      })

      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Living Room / south', width: 1.8, type: 'double' },
        }),
      )
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Living Room / north', width: 1.2, type: 'sliding' },
        }),
      )
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Bedroom 1 / south', width: 1.4, type: 'casement' },
        }),
      )

      const savesBefore = store.saveCalls.length
      const fullList = getText(await handleListOpenings(operations, {}))
      assertNoInternalTerminology(fullList)
      expect(store.saveCalls).toHaveLength(savesBefore)
      expect(fullList).toContain('3 openings in "List House":')
      expect(fullList).toContain('Floor 0 ("Ground floor"):')
      expect(fullList).toContain('Floor 1 ("Floor 1"):')
      expect(fullList.indexOf('Floor 0')).toBeLessThan(fullList.indexOf('Floor 1'))

      // Filter by floor, room, and kind
      const floor1Only = getText(await handleListOpenings(operations, { floor: 1 }))
      expect(floor1Only).toContain('1 opening in "List House":')
      expect(floor1Only).toContain('Bedroom 1 / south window 1')

      const doorsOnly = getText(await handleListOpenings(operations, { kind: 'door' }))
      expect(doorsOnly).toContain('1 opening in "List House":')
      expect(doorsOnly).toContain('Living Room / south door 1')

      const livingOnly = getText(await handleListOpenings(operations, { room: 'living room' }))
      expect(livingOnly).toContain('2 openings in "List House":')

      // Invalid filter errors
      expect(parseError(await handleListOpenings(operations, { floor: 5 })).code).toBe(
        'unknown_floor',
      )
      expect(parseError(await handleListOpenings(operations, { room: 'Nope' })).code).toBe(
        'unknown_name',
      )

      // Simulate 3D manual edit drifting away from metadata.bss (resize + move along wall)
      const door = (operations.findNodes({ type: 'door' }) as DoorNode[])[0]!
      const doorWall = operations.getNode(door.parentId as AnyNodeId) as WallNode
      const dirSign = doorWall.end[0] >= doorWall.start[0] ? 1 : -1
      operations.updateNode(door.id, {
        width: 1.5,
        position: [door.position[0] + 0.5 * dirSign, door.position[1], 0],
      })
      const driftedList = getText(await handleListOpenings(operations, { kind: 'door' }))
      expect(driftedList).toContain('"width":1.5')
      expect(driftedList).toContain('"offset":0.5')

      // Remove opening & test rollback on save failure
      store.failNextSave = true
      expect(
        parseError(await handleRemoveOpening(operations, { name: 'Bedroom 1 / south window 1' }))
          .code,
      ).toBe('storage_unavailable')
      expect(operations.findNodes({ type: 'window' })).toHaveLength(2)

      const removed = getText(
        await handleRemoveOpening(operations, { name: 'Bedroom 1 / south window 1' }),
      )
      expect(removed).toBe('Removed "Bedroom 1 / south window 1" from floor 1.\n0 new warnings.')
      expect(operations.findNodes({ type: 'window' })).toHaveLength(1)
    })
  })

  describe('room rename sync', () => {
    it('updates opening names and metadata.bss.on when the host room is renamed via update_room', async () => {
      await handleCreateProject(operations, { name: 'Rename House', lot: { width: 5, depth: 20 } })
      await handleCreateRoom(operations, {
        name: 'Front Room',
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 2.0 },
      })
      getText(
        await handleCreateOpening(operations, {
          kind: 'door',
          bss: { on: 'Front Room / south' },
        }),
      )
      getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Front Room / east' },
        }),
      )

      getText(
        await handleUpdateRoom(operations, {
          name: 'Front Room',
          new_name: 'Living Room',
        }),
      )

      const listed = getText(await handleListOpenings(operations, {}))
      expect(listed).toContain('"Living Room / south door 1"')
      expect(listed).toContain('"on":"Living Room / south"')
      expect(listed).toContain('"Living Room / east window 1"')
      expect(listed).toContain('"on":"Living Room / east"')
      expect(listed).not.toContain('Front Room')
    })

    it('places openings on an L-shaped room actual side without landing on nested child room walls', async () => {
      await handleCreateProject(operations, {
        name: 'L-Shape Openings',
        lot: { width: 6, depth: 12 },
      })
      // Master Bedroom: 5.8 x 5.0 m (x [-2.9..2.9])
      await handleCreateRoom(operations, {
        name: 'Master Bedroom',
        bss: { width: 'full', depth: 5.0, from: 'lot north edge' },
      })
      // Nested Master WC in north-east corner: 2.0 x 2.0 m (x [0.9..2.9])
      // Remaining north wall of Master Bedroom spans x [-2.9..0.9] (3.8 m)
      await handleCreateRoom(operations, {
        name: 'Master WC',
        bss: { in: 'Master Bedroom', width: 2.0, depth: 2.0, align: 'north-east' },
      })

      // Place window on Master Bedroom / north aligned east (should sit inside [-2.9..0.9], NOT [0.9..2.9] of Master WC!)
      const winText = getText(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Master Bedroom / north', width: 1.2, align: 'east', offset: 0.2 },
        }),
      )
      expect(winText).toContain('Master Bedroom / north window 1')

      const win = (operations.findNodes({ type: 'window' }) as WindowNode[])[0]!
      const hostWall = operations.getNode(win.parentId as AnyNodeId) as WallNode
      const wallMinX = Math.min(hostWall.start[0], hostWall.end[0])
      const wallMaxX = Math.max(hostWall.start[0], hostWall.end[0])
      expect(wallMinX).toBeCloseTo(-2.9, 3)
      expect(wallMaxX).toBeCloseTo(0.9, 3)

      const wallLen = Math.hypot(
        hostWall.end[0] - hostWall.start[0],
        hostWall.end[1] - hostWall.start[1],
      )
      const worldX =
        hostWall.start[0] + ((hostWall.end[0] - hostWall.start[0]) * win.position[0]) / wallLen
      // Expected east-aligned coord along [-2.9..0.9]: 0.9 - 0.2 - 1.2/2 = 0.1
      expect(worldX).toBeCloseTo(0.1, 3)

      // Opening wider than remaining 3.8 m north edge is rejected with wall_too_short
      const tooWide = parseError(
        await handleCreateOpening(operations, {
          kind: 'window',
          bss: { on: 'Master Bedroom / north', width: 4.5 },
        }),
      )
      expect(tooWide.code).toBe('wall_too_short')
    })
  })

  describe('MCP protocol integration', () => {
    it('registers all 4 opening tools without leaking Pascal terms and runs end-to-end', async () => {
      const isolatedBridge = new SceneBridge({
        runtime: createIsolatedSceneRuntime('openings-e2e'),
      })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const openingTools = listed.tools.filter((t) =>
          ['create_opening', 'update_opening', 'remove_opening', 'list_openings'].includes(t.name),
        )
        expect(openingTools).toHaveLength(4)
        for (const tool of openingTools) {
          assertNoInternalTerminology(JSON.stringify(tool))
        }

        await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E Openings', lot: { width: 5, depth: 20 } },
        })
        await client.callTool({
          name: 'create_room',
          arguments: {
            name: 'Living Room',
            bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
          },
        })

        const created = await client.callTool({
          name: 'create_opening',
          arguments: {
            kind: 'door',
            bss: { on: 'Living Room / south', width: 1.8, type: 'double' },
          },
        })
        expect(created.isError).toBeFalsy()
        const createdText = (created.content as Array<{ text: string }>)[0]!.text
        assertNoInternalTerminology(createdText)
        expect(createdText).toContain('Living Room / south door 1')

        const listRes = await client.callTool({ name: 'list_openings', arguments: {} })
        expect(listRes.isError).toBeFalsy()
        expect((listRes.content as Array<{ text: string }>)[0]!.text).toContain('double')

        const updateRes = await client.callTool({
          name: 'update_opening',
          arguments: {
            name: 'Living Room / south door 1',
            bss: { on: 'Living Room / west', width: 0.9, type: 'hinged' },
          },
        })
        expect(updateRes.isError).toBeFalsy()
        expect((updateRes.content as Array<{ text: string }>)[0]!.text).toContain(
          'Living Room / west door 1',
        )

        const removeRes = await client.callTool({
          name: 'remove_opening',
          arguments: { name: 'Living Room / west door 1' },
        })
        expect(removeRes.isError).toBeFalsy()
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
