// Import shims first so @pascal-app/core sees requestAnimationFrame.
import '../../shims'

import { beforeEach, describe, expect, it } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { resolveStairRailPaths, stairFootprintAABB } from '@pascal-app/core'
import type { FloorOpeningNode, LevelNode, StairNode } from '@pascal-app/core/schema'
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
  handleCreateLightWell,
  handleCreateStair,
  handleListLightWells,
  handleListStairs,
  handleRemoveLightWell,
  handleRemoveStair,
  handleUpdateLightWell,
  handleUpdateStair,
} from './index'
import type { CardinalDirection } from './placement'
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
        bss: { width: 'full', depth: 5.0, from: 'lot south edge', gap: 3.0 },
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
        ]
        const found = listed.tools.filter((t) => names.includes(t.name))
        expect(found).toHaveLength(8)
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
