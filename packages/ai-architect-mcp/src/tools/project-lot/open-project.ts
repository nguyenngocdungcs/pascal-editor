import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { findClosestNames, normalizeName } from '../../helpers/names'
import { readLotSummary, readProjectCounts } from '../../helpers/scene'
import { formatNumber } from '../../helpers/units'
import { computeLotBounds } from '../rooms/bss'

const SEARCH_LIMIT = 1000

export type OpenProjectInput = {
  name: string
}

export async function handleOpenProject(
  operations: SceneOperations,
  input: OpenProjectInput,
): Promise<ToolResult> {
  const trimmedName = input.name.trim()
  if (trimmedName.length === 0) {
    return toolError(
      'invalid_name',
      'Project name cannot be empty.',
      'Provide the name of an existing project, or call list_projects to see available projects.',
    )
  }

  if (!operations.hasStore) {
    return toolError(
      'storage_unavailable',
      'Project storage is unavailable.',
      'Check the server storage configuration and try again.',
    )
  }

  let allProjects: Awaited<ReturnType<SceneOperations['listScenes']>>
  try {
    allProjects = await operations.listScenes({ limit: SEARCH_LIMIT })
  } catch {
    return toolError(
      'storage_unavailable',
      'Could not read projects from storage.',
      'Check the server storage connection and try again.',
    )
  }
  const targetKey = normalizeName(trimmedName)
  const matches = allProjects.filter((p) => normalizeName(p.name) === targetKey)

  if (matches.length === 0) {
    const closest = findClosestNames(
      trimmedName,
      allProjects.map((p) => p.name),
    )
    let fix: string
    if (closest.length > 0) {
      fix = `Use one of: ${closest.map((n) => `"${n}"`).join(', ')}, or call list_projects.`
    } else if (allProjects.length > 0) {
      const sample = allProjects
        .slice(0, 5)
        .map((p) => `"${p.name}"`)
        .join(', ')
      fix = `Available projects: ${sample}. Call list_projects to see all.`
    } else {
      fix = 'No projects exist yet. Call create_project to start a new one.'
    }
    return toolError('unknown_name', `No project has the name "${trimmedName}".`, fix)
  }

  // Pick the most recently updated project when multiple share the same name.
  const sortedMatches = [...matches].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
  const chosen = sortedMatches[0]!

  let loaded: Awaited<ReturnType<SceneOperations['loadStoredScene']>>
  try {
    loaded = await operations.loadStoredScene(chosen.id)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return toolError(
      'load_failed',
      `Failed to read project "${chosen.name}": ${msg}`,
      'The previous session state was preserved. Try again or call list_projects.',
    )
  }

  if (!loaded) {
    return toolError(
      'load_failed',
      `Could not load project "${chosen.name}".`,
      'Call list_projects to verify the project still exists and try again.',
    )
  }

  // Snapshot previous state so we preserve it if loadJSON fails.
  const previousActive = operations.getActiveScene()
  const previousGraph = operations.exportSceneGraph()

  try {
    operations.loadJSON(loaded.graph)
    operations.setActiveScene(loaded)
  } catch (err) {
    try {
      operations.loadJSON(previousGraph)
      if (previousActive) {
        operations.setActiveScene(previousActive)
      } else {
        operations.clearActiveScene()
      }
    } catch {
      // Best-effort restore.
    }
    const msg = err instanceof Error ? err.message : String(err)
    return toolError(
      'load_failed',
      `Project "${chosen.name}" has invalid data and could not be loaded: ${msg}`,
      'The previous session state was preserved. Open another project or create a new one.',
    )
  }

  const lot = readLotSummary(operations)
  const { floors, rooms } = readProjectCounts(operations)
  const viewUrl = loaded.editorUrl ?? loaded.url ?? chosen.editorUrl ?? chosen.url

  const lotPart = lot
    ? `Lot: ${formatNumber(lot.width)} x ${formatNumber(lot.depth)} m (${formatNumber(lot.area)} m²).`
    : 'Lot: not set.'

  const lines = [`Opened project "${loaded.name}".`]
  if (viewUrl) {
    lines.push(`View URL: ${viewUrl}`)
  }
  lines.push(`${lotPart} Floors: ${floors}. Rooms: ${rooms}.`)
  if (lot) {
    const lotBounds = computeLotBounds(lot.width, lot.depth)
    const usableW = Number((lotBounds.innerMaxX - lotBounds.innerMinX).toFixed(2))
    const usableD = Number((lotBounds.innerMaxZ - lotBounds.innerMinZ).toFixed(2))
    lines.push(
      `Usable interior footprint: ${formatNumber(usableW)} x ${formatNumber(usableD)} m (0.1 m perimeter wall inset on each side).`,
    )
  }
  if (matches.length > 1) {
    lines.push(
      `Note: Found ${matches.length} projects with this name; opened the most recently updated one.`,
    )
  }
  lines.push('Call view_plan or list_rooms to inspect the current layout.')

  return toolSuccess(lines.join('\n'))
}

export function registerOpenProjectTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'open_project',
    {
      title: 'Open project',
      description:
        'Open a saved project by name (case-insensitive) into the current session and return a summary of its lot, floors, and rooms.',
      inputSchema: z.object({
        name: z.string().describe('Project name (case-insensitive).'),
      }),
    },
    async (args) => handleOpenProject(operations, args),
  )
}
