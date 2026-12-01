export type ToolErrorPayload = {
  code: string
  message: string
  fix: string
}

export type ToolErrorResult = {
  content: [{ type: 'text'; text: string }]
  isError: true
}

export type ToolSuccessResult = {
  content: [{ type: 'text'; text: string }]
}

export type ToolResult = ToolSuccessResult | ToolErrorResult

/**
 * Standard 3-part error response per mcp-shared-rules.md:
 * `{ code, message, fix }` with `isError: true`.
 */
export function toolError(code: string, message: string, fix: string): ToolErrorResult {
  const payload: ToolErrorPayload = { code, message, fix }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  }
}

export function toolSuccess(text: string): ToolSuccessResult {
  return {
    content: [{ type: 'text', text }],
  }
}
