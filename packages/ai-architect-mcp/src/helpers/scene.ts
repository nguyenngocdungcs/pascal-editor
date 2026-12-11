import {
  createSceneStore as createCoreSceneStore,
  createDocumentReader,
  createSceneEnvironment,
  reconcileDocument,
  type SceneRuntime,
} from '@pascal-app/core/runtime'
import type { LevelNode, SiteNode, ZoneNode } from '@pascal-app/core/schema'
import type { SceneOperations } from '@pascal-app/mcp'
import type { SceneMeta } from '@pascal-app/mcp/storage'
import {
  DEFAULT_FLOOR_0_HEIGHT_M,
  LOT_NORTH_ROTATION,
  LOT_SOUTH_FRONT_EDGE,
  roundToGrid,
} from './units'

const BOUNDS_EPSILON = 1e-4

/**
 * Create an isolated Pascal SceneRuntime so concurrent MCP sessions
 * (e.g. multiple HTTP clients) do not share the global Zustand store.
 */
export function createIsolatedSceneRuntime(label = 'ai-architect-mcp-session'): SceneRuntime {
  const environment = createSceneEnvironment(label)
  const store = createCoreSceneStore(environment)
  return {
    store,
    reader: () =>
      createDocumentReader(
        {
          nodes: () => store.getState().nodes,
          collections: () => store.getState().collections,
          materials: () => store.getState().materials,
          rootNodeIds: () => store.getState().rootNodeIds,
          installedPlugins: () => store.getState().installedPlugins,
          assertActive: () => environment.assertActive(),
        },
        null,
      ),
    run: (work) => environment.run(work),
    reconcile: (before, options) =>
      environment.run(() => reconcileDocument(store, before, options)),
  }
}

export type LotGeometryResult = {
  width: number
  depth: number
  area: number
  warningCount: number
}

/**
 * Find the single root SiteNode of the current project, if any.
 */
export function getSiteNode(operations: SceneOperations): SiteNode | null {
  const sites = operations.findNodes({ type: 'site' })
  return (sites[0] as SiteNode | undefined) ?? null
}

/**
 * Ensure floor 0 (`level === 0`) has the default ground-floor height (3.6 m).
 */
export function ensureFloor0Height(operations: SceneOperations): number {
  const levels = operations.findNodes({ type: 'level' }) as LevelNode[]
  const floor0 = levels.find((l) => l.level === 0)
  if (floor0 && floor0.height !== DEFAULT_FLOOR_0_HEIGHT_M) {
    operations.updateNode(floor0.id, { height: DEFAULT_FLOOR_0_HEIGHT_M })
  }
  return DEFAULT_FLOOR_0_HEIGHT_M
}

/**
 * Compute rectangular lot polygon centered at (0, 0) and update the SiteNode.
 * Vertex order: NW, NE, SE, SW so edge 2 (SE -> SW) is the south front edge.
 */
export function applyLotDimensions(
  operations: SceneOperations,
  rawWidth: number,
  rawDepth: number,
): LotGeometryResult {
  const width = roundToGrid(rawWidth)
  const depth = roundToGrid(rawDepth)
  const halfW = Number((width / 2).toFixed(4))
  const halfD = Number((depth / 2).toFixed(4))

  const points: [number, number][] = [
    [-halfW, -halfD], // 0: north-west
    [halfW, -halfD], // 1: north-east
    [halfW, halfD], // 2: south-east
    [-halfW, halfD], // 3: south-west
  ]

  let site = getSiteNode(operations)
  if (!site) {
    operations.loadDefault()
    site = getSiteNode(operations)
  }
  if (!site) {
    throw new Error('Could not initialize project lot.')
  }

  operations.updateNode(site.id, {
    polygon: { type: 'polygon', points },
    frontEdge: LOT_SOUTH_FRONT_EDGE,
    northRotation: LOT_NORTH_ROTATION,
  } as Partial<SiteNode>)

  const warningCount = countRoomsOutsideLot(operations, halfW, halfD)
  const area = Number((width * depth).toFixed(2))
  return { width, depth, area, warningCount }
}

/**
 * Count rooms (ZoneNodes) whose polygon extends outside the rectangular lot bounds.
 */
export function countRoomsOutsideLot(
  operations: SceneOperations,
  halfW: number,
  halfD: number,
): number {
  const zones = operations.findNodes({ type: 'zone' }) as ZoneNode[]
  let count = 0
  for (const zone of zones) {
    const outside = zone.polygon.some(
      ([x, z]) => Math.abs(x) > halfW + BOUNDS_EPSILON || Math.abs(z) > halfD + BOUNDS_EPSILON,
    )
    if (outside) count++
  }
  return count
}

/**
 * Read lot width, depth, and area from the current SiteNode polygon.
 */
export function readLotSummary(operations: SceneOperations): {
  width: number
  depth: number
  area: number
} | null {
  const site = getSiteNode(operations)
  const points = site?.polygon?.points
  if (!points || points.length < 3) return null

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY

  for (const [x, z] of points) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }

  const width = Number((maxX - minX).toFixed(2))
  const depth = Number((maxZ - minZ).toFixed(2))
  const area = Number((width * depth).toFixed(2))
  return { width, depth, area }
}

/**
 * Count user-visible floors (excluding Pascal technical roof containers) and rooms in the active project.
 */
export function readProjectCounts(operations: SceneOperations): {
  floors: number
  rooms: number
} {
  const levels = operations.findNodes({ type: 'level' }) as LevelNode[]
  const floors = levels.filter(
    (level) => !(level.metadata?.role === 'roof' && level.metadata?.aiArchitectRole !== 'roof'),
  ).length
  const rooms = operations.findNodes({ type: 'zone' }).length
  return { floors, rooms }
}

/**
 * Save the active project as a browser-visible draft, emit a live scene event
 * for SSE subscribers, and refresh active metadata.
 */
export async function saveDraft(
  operations: SceneOperations,
  operation: string,
): Promise<SceneMeta> {
  const active = operations.getActiveScene()
  if (!active) {
    throw new Error('No active project to save.')
  }
  const graph = operations.exportSceneGraph()
  const saved = await operations.saveScene({
    id: active.id,
    name: active.name,
    projectId: active.projectId,
    ownerId: active.ownerId,
    thumbnailUrl: active.thumbnailUrl,
    ...(active.version > 0 ? { expectedVersion: active.version } : {}),
    graph,
    saveMode: 'draft',
    publish: false,
    operation,
  })
  operations.setActiveScene(saved)
  if (operations.canAppendSceneEvents) {
    await operations.appendSceneEvent({
      sceneId: saved.id,
      version: saved.version,
      kind: operation,
      graph,
    })
  }
  return saved
}
