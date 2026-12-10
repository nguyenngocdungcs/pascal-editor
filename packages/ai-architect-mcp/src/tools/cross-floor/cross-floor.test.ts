// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { resolveStairRailPaths, stairFootprintAABB } from '@pascal-app/core'
import type {
  CeilingNode,
  ElevatorNode,
  FloorOpeningNode,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
} from '@pascal-app/core/schema'
import { stairSegmentFootprints } from '@pascal-app/core/stair-footprint'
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
import {
  handleCreateElevator,
  handleCreateLightWell,
  handleCreateStair,
  handleListLightWells,
  handleListStairs,
  handleRemoveLightWell,
  handleRemoveStair,
  handleUpdateElevator,
  handleUpdateLightWell,
  handleUpdateStair,
} from './index'
import { type CardinalDirection, getElevatorOuterBounds } from './placement'
import { climbToRotationDeg, mapCompassTurnToPascal } from './stair-bss'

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
  expect(text).not.toMatch(
    /\b(level|site|bldg|zone|wall|slab|ceil|stair|floor-opening)_[A-Za-z0-9_-]+\b/,
  )
}

function polygonCenter(poly: readonly [number, number][]): [number, number] {
  const n = poly.length
  return [poly.reduce((sum, [x]) => sum + x, 0) / n, poly.reduce((sum, [, z]) => sum + z, 0) / n]
}

describe('Cross-floor MCP tools (Group 5)', () => {
  let bridge: SceneBridge
  let store: MockSceneStore
  let operations: SceneOperations

  beforeEach(() => {
    bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime('cross-floor-test') })
    bridge.loadDefault()
    bridge.clearHistory()
    store = new MockSceneStore()
    operations = createSceneOperations({ bridge, store })
  })

  describe('Compass climb x turn geometry verification', () => {
    it('places the second flight on the exact compass turn side for all 4 climb x 2 perpendicular turn directions (L and U)', async () => {
      await handleCreateProject(operations, {
        name: 'Compass House',
        lot: { width: 12, depth: 20 },
      })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Hall',
        bss: { width: 10, depth: 10, from: 'lot south edge', align: 'center' },
      })

      const cases: Array<{
        climb: CardinalDirection
        turn: CardinalDirection
        expectedPascal: 'left' | 'right'
        /** Expected sign of (flight2Center - flight1Center) along the turn axis: -1 or +1 */
        axis: 'x' | 'z'
        sign: -1 | 1
      }> = [
        { climb: 'north', turn: 'west', expectedPascal: 'left', axis: 'x', sign: -1 },
        { climb: 'north', turn: 'east', expectedPascal: 'right', axis: 'x', sign: 1 },
        { climb: 'south', turn: 'east', expectedPascal: 'left', axis: 'x', sign: 1 },
        { climb: 'south', turn: 'west', expectedPascal: 'right', axis: 'x', sign: -1 },
        { climb: 'east', turn: 'north', expectedPascal: 'left', axis: 'z', sign: -1 },
        { climb: 'east', turn: 'south', expectedPascal: 'right', axis: 'z', sign: 1 },
        { climb: 'west', turn: 'south', expectedPascal: 'left', axis: 'z', sign: 1 },
        { climb: 'west', turn: 'north', expectedPascal: 'right', axis: 'z', sign: -1 },
      ]

      let idx = 0
      for (const layout of ['l', 'u'] as const) {
        for (const c of cases) {
          idx++
          expect(mapCompassTurnToPascal(c.climb, c.turn)).toBe(c.expectedPascal)
          const name = `Compass ${layout.toUpperCase()} ${idx}`
          const res = getText(
            await handleCreateStair(operations, {
              name,
              floor: 0,
              bss: {
                in: 'Hall',
                layout,
                climb: c.climb,
                turn: c.turn,
                width: 0.9,
              },
            }),
          )
          expect(res).toContain(`climbs ${c.climb} then turns ${c.turn}`)

          const stair = (operations.findNodes({ type: 'stair' }) as StairNode[]).find(
            (s) => s.name === name,
          )!
          expect(Math.round((stair.rotation * 180) / Math.PI)).toBe(climbToRotationDeg(c.climb))

          const polys = stairSegmentFootprints(stair, operations.getNodes())
          const firstFlightCenter = polygonCenter(polys[0]!)
          const secondFlightCenter = polygonCenter(polys[polys.length - 1]!)
          const delta =
            c.axis === 'x'
              ? secondFlightCenter[0] - firstFlightCenter[0]
              : secondFlightCenter[1] - firstFlightCenter[1]
          expect(Math.sign(delta)).toBe(c.sign)

          getText(await handleRemoveStair(operations, { name }))
        }
      }
    })
  })

  describe('create_stair', () => {
    it('returns no_active_project, rejects floor "roof", and prevents silent level creation when no upper floor exists', async () => {
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { from: 'lot west edge', climb: 'north' },
          }),
        ).code,
      ).toBe('no_active_project')

      await handleCreateProject(operations, { name: 'Single Floor', lot: { width: 5, depth: 20 } })
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 'roof',
            bss: { from: 'lot west edge', climb: 'north' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // No floor 1 exists yet -> must return unknown_floor and NOT silently create a floor
      const err = parseError(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { from: 'lot west edge', climb: 'north' },
        }),
      )
      expect(err.code).toBe('unknown_floor')
      expect(operations.findNodes({ type: 'level' })).toHaveLength(1)
    })

    it('creates straight, L, and U stairs with exact bounding-box alignment, omits auto steps from BSS, and cuts upper opening', async () => {
      await handleCreateProject(operations, { name: 'Townhouse', lot: { width: 5, depth: 20 } })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Stair Hall',
        bss: { width: 'full', depth: 5.4, from: 'lot south edge', gap: 2.8 },
      })
      await handleCreateRoom(operations, {
        name: 'Upper Hall',
        floor: 1,
        bss: { above: 'Stair Hall' },
      })

      const resText = getText(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { in: 'Stair Hall', align: 'center', layout: 'u', climb: 'north', turn: 'east' },
        }),
      )
      assertNoInternalTerminology(resText)
      expect(resText).toContain(
        'Created stair "Stair 1" on floor 0 (to floor 1): U-shape, width 0.9 m',
      )
      expect(resText).toContain('(auto), climbs north then turns east')
      expect(resText).toContain(
        'Defaults used: width = 0.9 m, railing = both, to_floor = next (floor 1).',
      )
      expect(resText).toContain('0 new warnings.')

      const stair = (operations.findNodes({ type: 'stair' }) as StairNode[])[0]!
      const savedBss = stair.metadata?.bss as Record<string, unknown>
      expect(savedBss.steps).toBeUndefined()
      expect(savedBss.lower_steps).toBeUndefined()
      expect(savedBss.layout).toBe('u')
      expect(savedBss.climb).toBe('north')
      expect(savedBss.turn).toBe('east')

      // Check bounding box is centered inside Stair Hall (x: [-2.4, 2.4] => center 0, z: [2.0, 7.0] => center 4.5)
      const aabb = stairFootprintAABB(stair, operations.getNodes())!
      expect((aabb.minX + aabb.maxX) / 2).toBeCloseTo(0, 1)
      expect((aabb.minZ + aabb.maxZ) / 2).toBeCloseTo(4.5, 1)

      // Upper FloorOpeningNode owned by Stair 1 exists on floor 1
      const floors = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      const openings = (
        operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]
      ).filter((o) => o.ownerId === stair.id && o.parentId === floors[1]!.id)
      expect(openings.length).toBeGreaterThanOrEqual(1)
    })

    it('supports explicit steps, lower_steps, to_floor: "none", climbing to "roof", and railing inner/outer mapping', async () => {
      await handleCreateProject(operations, { name: 'Roof Access', lot: { width: 6, depth: 20 } })
      await handleAddFloor(operations, { kind: 'roof' })
      await handleCreateRoom(operations, {
        name: 'Top Hall',
        floor: 0,
        bss: { width: 'full', depth: 6, from: 'lot south edge', gap: 2 },
      })
      await handleCreateRoom(operations, {
        name: 'Roof Terrace',
        floor: 'roof',
        bss: { above: 'Top Hall', outdoor: true },
      })

      // Stair climbing to roof floor with explicit steps, lower_steps, and inner railing
      const lText = getText(
        await handleCreateStair(operations, {
          name: 'Roof Stair',
          floor: 0,
          bss: {
            in: 'Top Hall',
            align: 'north-west',
            gap: 0.2,
            layout: 'l',
            climb: 'north',
            turn: 'east',
            width: 1.0,
            steps: 18,
            lower_steps: 10,
            railing: 'inner',
            railing_style: 'glass',
          },
        }),
      )
      expect(lText).toContain('on floor 0 (to roof floor): L-shape, width 1.0 m, 18 steps')
      const roofStair = (operations.findNodes({ type: 'stair' }) as StairNode[])[0]!
      const roofBss = roofStair.metadata?.bss as Record<string, unknown>
      expect(roofBss.steps).toBe(18)
      expect(roofBss.lower_steps).toBe(10)
      expect(roofBss.railing).toBe('inner')
      expect(roofBss.railing_style).toBe('glass')
      // climb=north, turn=east => pascalTurn='right' => railing='inner' maps to railingMode='right'
      expect(roofStair.railingMode).toBe('right')
      expect(roofStair.railingStyle).toBe('glass')

      // Verify Pascal rail path is on the inner side of the L turn
      const railPaths = resolveStairRailPaths(roofStair, operations.getNodes())
      expect(railPaths.length).toBeGreaterThan(0)
      expect(railPaths.every((p) => p.side === 'right')).toBe(true)

      // Porch steps with to_floor: "none" (no upper floor opening)
      const porchText = getText(
        await handleCreateStair(operations, {
          name: 'Porch Steps',
          floor: 0,
          bss: {
            from: 'lot south edge',
            align: 'center',
            layout: 'straight',
            climb: 'north',
            steps: 3,
            to_floor: 'none',
            railing: 'none',
          },
        }),
      )
      expect(porchText).toContain('(to no floor): straight, width 0.9 m, 3 steps')
      const porch = (operations.findNodes({ type: 'stair' }) as StairNode[]).find(
        (s) => s.name === 'Porch Steps',
      )!
      expect(porch.toLevelId).toBeNull()
      const porchOpenings = (
        operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]
      ).filter((o) => o.ownerId === porch.id)
      expect(porchOpenings).toHaveLength(0)
    })

    it('rejects invalid directions, unknown keys, invalid sizes, duplicate names, and invalid turn/railing combinations', async () => {
      await handleCreateProject(operations, {
        name: 'Validation House',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Hall',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 2 },
      })

      // Forbidden direction words
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', climb: 'left' },
          }),
        ).code,
      ).toBe('invalid_direction')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { left_of: 'Hall', climb: 'north' },
          }),
        ).code,
      ).toBe('invalid_direction')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', layout: 'l', climb: 'north', turn: 'right' },
          }),
        ).code,
      ).toBe('invalid_direction')

      // Unknown bss key
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', climb: 'north', structure: 'concrete' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // Parallel turn or turn on straight or inner railing on straight
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', layout: 'l', climb: 'north', turn: 'south' },
          }),
        ).code,
      ).toBe('invalid_parameter')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', layout: 'straight', climb: 'north', turn: 'east' },
          }),
        ).code,
      ).toBe('invalid_parameter')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', layout: 'straight', climb: 'north', railing: 'inner' },
          }),
        ).code,
      ).toBe('invalid_parameter')

      // Invalid sizes
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', climb: 'north', width: 0.5 },
          }),
        ).code,
      ).toBe('invalid_size')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', layout: 'straight', climb: 'north', steps: 1 },
          }),
        ).code,
      ).toBe('invalid_size')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: { in: 'Hall', layout: 'l', climb: 'north', turn: 'east', steps: 3 },
          }),
        ).code,
      ).toBe('invalid_size')
      expect(
        parseError(
          await handleCreateStair(operations, {
            floor: 0,
            bss: {
              in: 'Hall',
              layout: 'l',
              climb: 'north',
              turn: 'east',
              steps: 10,
              lower_steps: 10,
            },
          }),
        ).code,
      ).toBe('invalid_size')

      // Duplicate name matching a room
      expect(
        parseError(
          await handleCreateStair(operations, {
            name: 'hall',
            floor: 0,
            bss: { in: 'Hall', climb: 'north' },
          }),
        ).code,
      ).toBe('duplicate_name')

      // Unknown anchor
      const unknownErr = parseError(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { in: 'Hal', climb: 'north' },
        }),
      )
      expect(unknownErr.code).toBe('unknown_name')
      expect(unknownErr.fix).toContain('Hall')
    })
  })

  describe('above, update_stair, remove_stair, list_stairs, and rename sync', () => {
    it('stacks stairs via above (inheriting layout/climb/turn/width), updates via PUT, syncs renames, and removes cleanly', async () => {
      await handleCreateProject(operations, { name: '3-Story', lot: { width: 5, depth: 20 } })
      await handleAddFloor(operations, {}) // floor 1
      await handleAddFloor(operations, {}) // floor 2
      await handleCreateRoom(operations, {
        name: 'Stair Hall',
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })
      await handleCreateRoom(operations, {
        name: 'Hall 1',
        floor: 1,
        bss: { above: 'Stair Hall' },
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
          bss: {
            in: 'Stair Hall',
            align: 'west',
            layout: 'u',
            climb: 'north',
            turn: 'east',
            width: 0.95,
          },
        }),
      )

      // Stacked stair on floor 1 using above
      const s2Text = getText(
        await handleCreateStair(operations, {
          name: 'Stair 2',
          floor: 1,
          bss: { above: 'Stair 1' },
        }),
      )
      expect(s2Text).toContain('U-shape, width 0.95 m')
      expect(s2Text).toContain('climbs north then turns east')

      // Create light well north_of Stair 2 on floor 1
      getText(
        await handleCreateLightWell(operations, {
          name: 'Well 1',
          floor: 1,
          bss: { width: 1.5, depth: 1.5, north_of: 'Stair 2' },
        }),
      )

      // Rename Stair 1 -> Main Stair via update_stair (with new BSS replacing old via PUT)
      const updText = getText(
        await handleUpdateStair(operations, {
          name: 'Stair 1',
          new_name: 'Main Stair',
          bss: {
            in: 'Stair Hall',
            align: 'east',
            layout: 'l',
            climb: 'north',
            turn: 'west',
            width: 1.0,
            steps: 18,
          },
        }),
      )
      expect(updText).toContain('Updated stair "Stair 1" -> "Main Stair"')
      expect(updText).toContain('L-shape, width 1.0 m, 18 steps')

      // Stair 2's metadata.bss.above was synced to "Main Stair"
      const listS1 = getText(await handleListStairs(operations, { floor: 1 }))
      expect(listS1).toContain('"above":"Main Stair"')

      // Rename Stair Hall -> Central Core via update_room -> syncs Stair 1's metadata.bss.in
      getText(
        await handleUpdateRoom(operations, {
          name: 'Stair Hall',
          new_name: 'Central Core',
        }),
      )
      const listS0 = getText(await handleListStairs(operations, { floor: 0 }))
      expect(listS0).toContain('"in":"Central Core"')

      // Remove Main Stair -> deletes stair, segments, and its owned floor openings on floor 1
      const remText = getText(await handleRemoveStair(operations, { name: 'main stair' }))
      expect(remText).toContain('Removed stair "Main Stair" from floor 0.')
      expect(operations.findNodes({ type: 'stair' })).toHaveLength(1)
      const stair2Node = (operations.findNodes({ type: 'stair' }) as StairNode[])[0]!
      expect(stair2Node.name).toBe('Stair 2')
      // Main Stair's owned floor openings are gone; only Stair 2's owned openings remain (1 floor slab opening on floor 2)
      const remainingStairOpenings = (
        operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]
      ).filter((o) => o.source === 'stair')
      expect(remainingStairOpenings.every((o) => o.ownerId === stair2Node.id)).toBe(true)
      expect(remainingStairOpenings.filter((o) => o.drawnOn === 'floor')).toHaveLength(1)
    })

    it('rolls back update_stair if draft save fails', async () => {
      await handleCreateProject(operations, {
        name: 'Rollback Stair',
        lot: { width: 5, depth: 20 },
      })
      await handleAddFloor(operations, {})
      getText(
        await handleCreateStair(operations, {
          name: 'Stair 1',
          floor: 0,
          bss: { from: 'lot west edge', climb: 'north' },
        }),
      )

      store.failNextSave = true
      const err = parseError(
        await handleUpdateStair(operations, {
          name: 'Stair 1',
          new_name: 'Broken Rename',
        }),
      )
      expect(err.code).toBe('storage_unavailable')
      const stair = (operations.findNodes({ type: 'stair' }) as StairNode[])[0]!
      expect(stair.name).toBe('Stair 1')
    })
  })

  describe('Light well tools (create, update, remove, list)', () => {
    it('rejects floor 0 with invalid_floor, creates on floor >= 1 and roof, resolves "full", inherits via above, updates, and removes', async () => {
      await handleCreateProject(operations, { name: 'Light House', lot: { width: 5, depth: 20 } })
      await handleAddFloor(operations, {}) // floor 1
      await handleAddFloor(operations, { kind: 'roof' }) // roof

      await handleCreateRoom(operations, {
        name: 'Living Room',
        floor: 0,
        bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
      })
      await handleCreateRoom(operations, {
        name: 'Master',
        floor: 1,
        bss: { above: 'Living Room' },
      })

      // floor: 0 rejected with invalid_floor
      expect(
        parseError(
          await handleCreateLightWell(operations, {
            floor: 0,
            bss: { width: 1.5, depth: 2.0, from: 'lot north edge' },
          }),
        ).code,
      ).toBe('invalid_floor')

      // Create on floor 1 inside Master with width: "full"
      const lw1Text = getText(
        await handleCreateLightWell(operations, {
          floor: 1,
          bss: { width: 'full', depth: 1.5, in: 'Master', align: 'north' },
        }),
      )
      assertNoInternalTerminology(lw1Text)
      expect(lw1Text).toContain(
        'Created light well "Light Well 1" on floor 1 (cuts floor 1 slab and floor 0 ceiling): 4.8 x 1.5 m',
      )

      // Create on roof above Light Well 1 (inherits width & depth)
      const lwRoofText = getText(
        await handleCreateLightWell(operations, {
          name: 'Roof Skylight Shaft',
          floor: 'roof',
          bss: { above: 'Light Well 1' },
        }),
      )
      expect(lwRoofText).toContain(
        'Created light well "Roof Skylight Shaft" on roof floor (cuts roof floor slab and floor 1 ceiling): 4.8 x 1.5 m',
      )

      // Rename Light Well 1 -> Atrium Shaft -> syncs Roof Skylight Shaft's above
      const updLw = getText(
        await handleUpdateLightWell(operations, {
          name: 'Light Well 1',
          new_name: 'Atrium Shaft',
          bss: { width: 2.0, depth: 2.0, from: 'lot north edge', align: 'center' },
        }),
      )
      expect(updLw).toContain(
        'Updated light well "Light Well 1" -> "Atrium Shaft" on floor 1: 2.0 x 2.0 m.',
      )

      const listRoof = getText(await handleListLightWells(operations, { floor: 'roof' }))
      expect(listRoof).toContain('"above":"Atrium Shaft"')

      const remLw = getText(await handleRemoveLightWell(operations, { name: 'atrium shaft' }))
      expect(remLw).toContain('Removed light well "Atrium Shaft" from floor 1.')
      const listAll = getText(await handleListLightWells(operations, {}))
      expect(listAll).toContain('1 light well in "Light House"')
    })
  })

  describe('U-stair well_width (Flow 2 & Flow 4)', () => {
    it('rejects well_width without explicit layout: "u" and rejects negative well_width', async () => {
      await handleCreateProject(operations, { name: 'Well Reject', lot: { width: 8, depth: 20 } })
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Hall',
        bss: { width: 'full', depth: 6, from: 'lot south edge', gap: 2 },
      })

      // Omitting layout defaults to straight -> must NOT auto-infer layout: "u"
      const noLayoutErr = parseError(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { in: 'Hall', climb: 'north', turn: 'east', well_width: 1.5 },
        }),
      )
      expect(noLayoutErr.code).toBe('invalid_parameter')
      assertNoInternalTerminology(JSON.stringify(noLayoutErr))

      const straightErr = parseError(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { in: 'Hall', layout: 'straight', climb: 'north', well_width: 1.5 },
        }),
      )
      expect(straightErr.code).toBe('invalid_parameter')

      const lErr = parseError(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { in: 'Hall', layout: 'l', climb: 'north', turn: 'east', well_width: 1.5 },
        }),
      )
      expect(lErr.code).toBe('invalid_parameter')

      const negErr = parseError(
        await handleCreateStair(operations, {
          floor: 0,
          bss: { in: 'Hall', layout: 'u', climb: 'north', turn: 'east', well_width: -0.5 },
        }),
      )
      expect(negErr.code).toBe('invalid_size')
    })

    it('builds a 5-segment U-stair with exact inner well_width gap, syncs destination FloorOpeningNode, inherits via above, and supports update_stair / list_stairs', async () => {
      await handleCreateProject(operations, { name: 'U-Well House', lot: { width: 8, depth: 20 } })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Core 0',
        floor: 0,
        bss: { width: 'full', depth: 6, from: 'lot south edge', gap: 2 },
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

      const createdText = getText(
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
      assertNoInternalTerminology(createdText)
      expect(createdText).toContain('well 1.6 m')
      expect(createdText).toContain('entry from south, exits south on floor 1')
      expect(createdText).toContain('"well_width":1.6')

      const nodes = operations.getNodes()
      const stair1 = (operations.findNodes({ type: 'stair' }) as StairNode[]).find(
        (s) => s.name === 'Core Stair 1',
      )!
      const segs = stair1.children.map((id) => nodes[id] as StairSegmentNode)
      expect(segs).toHaveLength(5)
      expect(segs[0]!.segmentType).toBe('stair')
      expect(segs[1]!.segmentType).toBe('landing')
      expect(segs[2]!.segmentType).toBe('landing')
      expect(segs[2]!.attachmentSide).toBe('right') // north -> east = right
      expect(segs[2]!.length).toBeCloseTo(1.6, 4)
      expect(segs[2]!.height).toBe(0)
      expect(segs[2]!.stepCount).toBe(0)
      expect(segs[3]!.segmentType).toBe('landing')
      expect(segs[3]!.attachmentSide).toBe('front')
      expect(segs[4]!.segmentType).toBe('stair')

      const aabb = stairFootprintAABB(stair1, nodes)!
      expect(aabb.maxX - aabb.minX).toBeCloseTo(2 * 0.9 + 1.6, 2)

      // Check inner gap between flight1 and flight2 segment polygons is exactly 1.6 m
      const segPolys = stairSegmentFootprints(stair1, nodes)
      expect(segPolys).toHaveLength(5)
      const f1MaxX = Math.max(...segPolys[0]!.map(([x]) => x))
      const f2MinX = Math.min(...segPolys[4]!.map(([x]) => x))
      expect(f2MinX - f1MaxX).toBeCloseTo(1.6, 2)

      // Destination FloorOpeningNode on floor 1 covers the widened 3.4 m stair
      const floors = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      const opening1 = (operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]).find(
        (o) => o.ownerId === stair1.id && o.parentId === floors[1]!.id,
      )!
      expect(opening1).toBeDefined()
      const opXs = opening1.polygon.map(([x]) => x)
      expect(Math.max(...opXs) - Math.min(...opXs)).toBeGreaterThanOrEqual(3.4)

      // Stack Core Stair 2 via above -> inherits well_width: 1.6
      const s2Text = getText(
        await handleCreateStair(operations, {
          name: 'Core Stair 2',
          floor: 1,
          bss: { above: 'Core Stair 1' },
        }),
      )
      expect(s2Text).toContain('well 1.6 m')
      expect(s2Text).toContain('"well_width":1.6')

      // update_stair changes well_width to 1.2
      const updText = getText(
        await handleUpdateStair(operations, {
          name: 'Core Stair 1',
          bss: {
            in: 'Core 0',
            align: 'center',
            layout: 'u',
            climb: 'north',
            turn: 'east',
            width: 0.9,
            well_width: 1.2,
          },
        }),
      )
      expect(updText).toContain('well 1.2 m')
      expect(updText).toContain('entry from south, exits south on floor 1')
      const stair1After = (operations.findNodes({ type: 'stair' }) as StairNode[]).find(
        (s) => s.name === 'Core Stair 1',
      )!
      const aabbAfter = stairFootprintAABB(stair1After, operations.getNodes())!
      expect(aabbAfter.maxX - aabbAfter.minX).toBeCloseTo(2 * 0.9 + 1.2, 2)

      // list_stairs reports well_width and entry/exit
      const listText = getText(await handleListStairs(operations, {}))
      expect(listText).toContain('well 1.2 m')
      expect(listText).toContain('entry from south, exits south on floor 1')
    })
  })

  describe('Elevator tools (Flow 1: create_elevator & update_elevator)', () => {
    it('creates ElevatorNode on BuildingNode, maps all 4 door_facing rotations & asymmetric outer footprints, and syncs slab/ceiling openings', async () => {
      await handleCreateProject(operations, { name: 'Lift House', lot: { width: 10, depth: 20 } })
      await handleAddFloor(operations, {}) // floor 1
      await handleAddFloor(operations, {}) // floor 2
      await handleAddFloor(operations, { kind: 'roof' }) // roof

      await handleCreateRoom(operations, {
        name: 'Core 0',
        floor: 0,
        bss: { width: 'full', depth: 8, from: 'lot south edge', gap: 2 },
      })
      await handleCreateRoom(operations, {
        name: 'Core 1',
        floor: 1,
        bss: { above: 'Core 0' },
      })

      const resText = getText(
        await handleCreateElevator(operations, {
          name: 'Main Elevator',
          bss: {
            in: 'Core 0',
            align: 'center',
            width: 1.8,
            depth: 1.4,
            door_facing: 'east',
            shaft_style: 'glass',
            door_style: 'single-left',
            skip_floors: [1],
          },
        }),
      )
      assertNoInternalTerminology(resText)
      expect(resText).toContain(
        'Created elevator "Main Elevator" (floors 0 -> 2, skipping 1): outer 1.8 x 1.4 m, door facing east, glass shaft, single-left door.',
      )
      // Default to_floor excludes roof when standard floors exist above from_floor
      expect(resText).toContain('"to_floor":2')

      const elevator = (operations.findNodes({ type: 'elevator' }) as ElevatorNode[])[0]!
      const building = operations.findNodes({ type: 'building' })[0]!
      expect(elevator.parentId).toBe(building.id)
      expect(elevator.rotation).toBeCloseTo(-Math.PI / 2, 5)
      expect(elevator.disabledLevelIds).toHaveLength(1)

      // Outer footprint matches bss.width (1.8 EW) x bss.depth (1.4 NS) despite east rotation
      const bounds = getElevatorOuterBounds(elevator)
      expect(bounds.maxX - bounds.minX).toBeCloseTo(1.8, 3)
      expect(bounds.maxZ - bounds.minZ).toBeCloseTo(1.4, 3)

      // Check slab hole on floor 1 and ceiling hole on floor 0
      const floors = (operations.findNodes({ type: 'level' }) as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      )
      const floor1Slab = (operations.findNodes({ type: 'slab' }) as SlabNode[]).find(
        (s) => s.parentId === floors[1]!.id,
      )!
      expect(floor1Slab.holes.length).toBeGreaterThanOrEqual(1)
      const floor0Ceiling = (operations.findNodes({ type: 'ceiling' }) as CeilingNode[]).find(
        (c) => c.parentId === floors[0]!.id,
      )!
      expect(floor0Ceiling.holes.length).toBeGreaterThanOrEqual(1)

      // Creating a room on floor 2 AFTER the elevator must preserve elevator cutout on floor 2 slab via rooms/helpers.ts
      await handleCreateRoom(operations, {
        name: 'Core 2',
        floor: 2,
        bss: { above: 'Core 1' },
      })
      const floor2Slab = (operations.findNodes({ type: 'slab' }) as SlabNode[]).find(
        (s) => s.parentId === floors[2]!.id,
      )!
      expect(floor2Slab.holes.length).toBeGreaterThanOrEqual(1)

      // Check all 4 door_facing rotations via update_elevator (PUT semantics)
      const facingRotations: Array<[CardinalDirection, number]> = [
        ['north', 0],
        ['west', Math.PI / 2],
        ['south', Math.PI],
        ['east', -Math.PI / 2],
      ]
      for (const [facing, expectedRot] of facingRotations) {
        const upd = getText(
          await handleUpdateElevator(operations, {
            name: 'Main Elevator',
            bss: {
              in: 'Core 0',
              align: 'center',
              width: 1.8,
              depth: 1.4,
              from_floor: 0,
              to_floor: 'roof',
              door_facing: facing,
            },
          }),
        )
        assertNoInternalTerminology(upd)
        const updated = (operations.findNodes({ type: 'elevator' }) as ElevatorNode[])[0]!
        expect(updated.rotation).toBeCloseTo(expectedRot, 5)
        const b = getElevatorOuterBounds(updated)
        expect(b.maxX - b.minX).toBeCloseTo(1.8, 3)
        expect(b.maxZ - b.minZ).toBeCloseTo(1.4, 3)
        // PUT cleared skip_floors, shaft_style back to solid
        expect(updated.disabledLevelIds).toEqual([])
        expect(updated.shaftStyle).toBe('solid')
      }
    })

    it('supports anchoring stairs/light wells relative to an elevator across served floors and cascades rename', async () => {
      await handleCreateProject(operations, { name: 'Anchor Lift', lot: { width: 10, depth: 20 } })
      await handleAddFloor(operations, {})
      await handleAddFloor(operations, {})
      await handleCreateRoom(operations, {
        name: 'Hall 0',
        floor: 0,
        bss: { width: 'full', depth: 8, from: 'lot south edge', gap: 2 },
      })
      await handleCreateRoom(operations, {
        name: 'Hall 1',
        floor: 1,
        bss: { above: 'Hall 0' },
      })

      getText(
        await handleCreateElevator(operations, {
          name: 'Lift A',
          bss: { in: 'Hall 0', align: 'center', width: 1.5, depth: 1.5, door_facing: 'south' },
        }),
      )

      // Light well on floor 1 anchored north_of Lift A (even though Lift A started on floor 0)
      const lwText = getText(
        await handleCreateLightWell(operations, {
          name: 'Atrium 1',
          floor: 1,
          bss: { width: 1.5, depth: 1.5, north_of: 'Lift A', align: 'center', gap: 0.2 },
        }),
      )
      expect(lwText).toContain('Created light well "Atrium 1" on floor 1')

      // Rename Lift A -> Central Lift and verify Atrium 1 BSS updated
      const renameText = getText(
        await handleUpdateElevator(operations, {
          name: 'Lift A',
          new_name: 'Central Lift',
        }),
      )
      expect(renameText).toContain('Updated elevator "Lift A" -> "Central Lift"')
      const lw = (operations.findNodes({ type: 'floor-opening' }) as FloorOpeningNode[]).find(
        (o) => o.name === 'Atrium 1',
      )!
      expect((lw.metadata?.bss as Record<string, unknown> | undefined)?.north_of).toBe(
        'Central Lift',
      )
    })

    it('defaults to_floor to roof when only floor 0 and roof exist, and rejects invalid elevator inputs cleanly', async () => {
      await handleCreateProject(operations, {
        name: 'Two Floor Roof',
        lot: { width: 8, depth: 16 },
      })
      await handleCreateRoom(operations, {
        name: 'Ground',
        floor: 0,
        bss: { width: 'full', depth: 6, from: 'lot south edge', gap: 2 },
      })

      // Only 1 floor exists -> error
      const oneFloorErr = parseError(
        await handleCreateElevator(operations, {
          bss: { in: 'Ground', door_facing: 'south' },
        }),
      )
      expect(oneFloorErr.code).toBe('unknown_floor')
      assertNoInternalTerminology(JSON.stringify(oneFloorErr))

      // Add roof -> now 2 floors [0, roof] -> default to_floor picks roof
      await handleAddFloor(operations, { kind: 'roof' })
      const okRoof = getText(
        await handleCreateElevator(operations, {
          bss: { in: 'Ground', door_facing: 'south' },
        }),
      )
      expect(okRoof).toContain('floors 0 -> roof')
      expect(okRoof).toContain('"to_floor":"roof"')

      // Validation errors
      const noFacing = parseError(await handleCreateElevator(operations, { bss: { in: 'Ground' } }))
      expect(noFacing.code).toBe('invalid_parameter')

      const badDir = parseError(
        await handleCreateElevator(operations, { bss: { in: 'Ground', door_facing: 'front' } }),
      )
      expect(badDir.code).toBe('invalid_direction')

      const badFrom = parseError(
        await handleCreateElevator(operations, {
          bss: { in: 'Ground', from_floor: 'roof', door_facing: 'south' },
        }),
      )
      expect(badFrom.code).toBe('invalid_parameter')

      const badTo = parseError(
        await handleCreateElevator(operations, {
          bss: { in: 'Ground', from_floor: 0, to_floor: 0, door_facing: 'south' },
        }),
      )
      expect(badTo.code).toBe('invalid_parameter')

      const smallSize = parseError(
        await handleCreateElevator(operations, {
          bss: { in: 'Ground', width: 0.8, door_facing: 'south' },
        }),
      )
      expect(smallSize.code).toBe('invalid_size')

      const dupName = parseError(
        await handleCreateElevator(operations, {
          name: 'Ground',
          bss: { in: 'Ground', door_facing: 'south' },
        }),
      )
      expect(dupName.code).toBe('duplicate_name')
    })
  })

  describe('MCP protocol integration', () => {
    it('registers all 8 cross-floor tools cleanly without leaking Pascal terminology', async () => {
      const isolatedBridge = new SceneBridge({
        runtime: createIsolatedSceneRuntime('cross-floor-e2e'),
      })
      isolatedBridge.loadDefault()
      const server = createAiArchitectMcpServer({ bridge: isolatedBridge, store })
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '0.1.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const names = [
          'create_stair',
          'update_stair',
          'remove_stair',
          'list_stairs',
          'create_light_well',
          'update_light_well',
          'remove_light_well',
          'list_light_wells',
          'create_elevator',
          'update_elevator',
        ]
        const found = listed.tools.filter((t) => names.includes(t.name))
        expect(found).toHaveLength(10)
        expect(listed.tools.some((t) => t.name === 'remove_elevator')).toBe(false)
        expect(listed.tools.some((t) => t.name === 'list_elevators')).toBe(false)
        for (const tool of found) {
          assertNoInternalTerminology(JSON.stringify(tool))
        }

        await client.callTool({
          name: 'create_project',
          arguments: { name: 'E2E CrossFloor', lot: { width: 5, depth: 20 } },
        })
        await client.callTool({
          name: 'add_floor',
          arguments: {},
        })
        await client.callTool({
          name: 'create_room',
          arguments: {
            name: 'Stair Hall',
            bss: { width: 'full', depth: 5, from: 'lot south edge', gap: 3 },
          },
        })
        const stairRes = await client.callTool({
          name: 'create_stair',
          arguments: {
            floor: 0,
            bss: { in: 'Stair Hall', layout: 'u', climb: 'north', turn: 'east' },
          },
        })
        expect(stairRes.isError).toBeFalsy()
        const stairText = (stairRes.content as Array<{ text: string }>)[0]!.text
        expect(stairText).toContain('Created stair "Stair 1"')
        assertNoInternalTerminology(stairText)

        // Forbidden direction passed through via .passthrough() returns structured invalid_direction
        const badDir = await client.callTool({
          name: 'create_light_well',
          arguments: {
            floor: 1,
            bss: { width: 1.5, depth: 2.0, left_of: 'Stair 1' },
          },
        })
        expect(badDir.isError).toBe(true)
        const errPayload = JSON.parse((badDir.content as Array<{ text: string }>)[0]!.text)
        expect(errPayload.code).toBe('invalid_direction')
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
