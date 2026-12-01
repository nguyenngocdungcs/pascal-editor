import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'

const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100

export type ListProjectsInput = {
  limit?: number
}

export async function handleListProjects(
  operations: SceneOperations,
  input: ListProjectsInput = {},
): Promise<ToolResult> {
  const limit = input.limit ?? DEFAULT_LIST_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    return toolError(
      'invalid_limit',
      `Limit ${limit} is out of range.`,
      `Pass an integer limit between 1 and ${MAX_LIST_LIMIT}.`,
    )
  }

  if (!operations.hasStore) {
    return toolError(
      'storage_unavailable',
      'Project storage is unavailable.',
      'Check the server storage configuration and try again.',
    )
  }

  let projects: Awaited<ReturnType<SceneOperations['listScenes']>>
  try {
    projects = await operations.listScenes({ limit })
  } catch {
    return toolError(
      'storage_unavailable',
      'Could not read projects from storage.',
      'Check the server storage connection and try again.',
    )
  }
  if (projects.length === 0) {
    return toolSuccess('No projects found. Call create_project to start a new one.')
  }

  const active = operations.getActiveScene()
  const lines = [
    `Found ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}:`,
    ...projects.map((project, index) => {
      const isActive =
        active !== null &&
        (active.id === project.id ||
          (active.projectId !== null && active.projectId === project.projectId))
      const updatedDate = project.updatedAt.slice(0, 10)
      const url = project.editorUrl ?? project.url
      const activeTag = isActive ? ' (active)' : ''
      const urlPart = url ? `, URL: ${url}` : ''
      return `${index + 1}. "${project.name}"${activeTag} — updated ${updatedDate}${urlPart}`
    }),
  ]

  return toolSuccess(lines.join('\n'))
}

export function registerListProjectsTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'List saved projects for the current user so you can choose one to open.',
      inputSchema: z.object({
        limit: z
          .number()
          .optional()
          .describe('Maximum number of projects to return (default 20, max 100).'),
      }),
    },
    async (args) => handleListProjects(operations, args),
  )
}
