import type { McpServer } from '@modelcontextprotocol/server'
import type { SceneOperations } from '@pascal-app/mcp'
import { z } from 'zod'
import { type ToolResult, toolError, toolSuccess } from '../../helpers/errors'
import { formatItemDimensions } from './bss'
import { ITEM_CATEGORIES, type ItemCategory, searchItemCatalog } from './catalog'

export type SearchItemsInput = {
  query?: string
  category?: ItemCategory | string
  limit?: number
}

export async function handleSearchItems(
  _operations: SceneOperations,
  input: SearchItemsInput = {},
): Promise<ToolResult> {
  if (input.category !== undefined) {
    if (
      typeof input.category !== 'string' ||
      !ITEM_CATEGORIES.includes(input.category as ItemCategory)
    ) {
      return toolError(
        'invalid_parameter',
        `Invalid category "${String(input.category)}".`,
        `Use one of: ${ITEM_CATEGORIES.join(', ')}.`,
      )
    }
  }

  if (
    input.limit !== undefined &&
    (typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 50)
  ) {
    return toolError(
      'invalid_parameter',
      `Invalid limit "${String(input.limit)}".`,
      'Pass limit as an integer between 1 and 50 (default 20).',
    )
  }

  const queryText = input.query?.trim()
  const { items, total } = searchItemCatalog({
    query: queryText,
    category: input.category,
    limit: input.limit,
  })

  if (total === 0) {
    const scope = [
      queryText ? `"${queryText}"` : null,
      input.category ? `in category "${input.category}"` : null,
    ]
      .filter(Boolean)
      .join(' ')
    return toolSuccess(
      `No items matched${scope ? ` ${scope}` : ''}. Try a broader query or omit category.`,
    )
  }

  const header = queryText
    ? `${total} ${total === 1 ? 'item' : 'items'} matched "${queryText}" (showing ${items.length} of ${total}):`
    : input.category
      ? `${total} ${total === 1 ? 'item' : 'items'} in category "${input.category}" (showing ${items.length} of ${total}):`
      : `${total} items in catalog (showing ${items.length} of ${total}):`

  const lines = items.map((item) => {
    const dims = (item.dimensions ?? [1, 1, 1]) as [number, number, number]
    let placement: string
    if (item.attachTo === 'wall' || item.attachTo === 'wall-side') {
      placement = 'wall'
    } else if (item.attachTo === 'ceiling') {
      placement = 'ceiling'
    } else if (item.surface?.height !== undefined) {
      placement = `floor, surface (${item.surface.height.toFixed(2)} m)`
    } else {
      placement = 'floor'
    }
    return `- ${item.id} | ${item.name} [${item.category}] | ${formatItemDimensions(dims)} | ${placement}`
  })

  return toolSuccess([header, ...lines].join('\n'))
}

export function registerSearchItemsTool(server: McpServer, operations: SceneOperations): void {
  server.registerTool(
    'search_items',
    {
      title: 'Search catalog items',
      description:
        'Search available furniture, kitchen, bathroom, appliance, and outdoor items in the catalog by keyword or category to find exact asset IDs, dimensions, and attachment types before calling create_item.',
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe(
            'Optional keyword to match item name, asset ID, or tag (e.g. "bed", "sofa", "kitchen", "scooter"). Omit to list by category.',
          ),
        category: z
          .enum(ITEM_CATEGORIES)
          .optional()
          .describe(
            'Optional category filter: "furniture", "kitchen", "bathroom", "appliance", or "outdoor".',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum number of items to return (1..50). Defaults to 20.'),
      }),
    },
    async (args) => handleSearchItems(operations, args),
  )
}
