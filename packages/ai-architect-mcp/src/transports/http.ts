import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import type { McpServer } from '@modelcontextprotocol/server'

const DEFAULT_HOST = '127.0.0.1'
const ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS'
const ALLOWED_HEADERS = 'authorization, content-type, mcp-session-id, mcp-protocol-version'

export type HttpTransportHandle = {
  host: string
  port: number
  close(): Promise<void>
}

export type HttpTransportOptions = {
  host?: string
}

/**
 * Connect AI Architect MCP server over Streamable HTTP (stateful per session).
 * Defaults to 127.0.0.1 and only permits loopback/same-host browser origins.
 */
export async function connectHttp(
  createMcpServer: () => McpServer,
  port: number,
  options: HttpTransportOptions = {},
): Promise<HttpTransportHandle> {
  const host = options.host ?? DEFAULT_HOST
  const transports = new Map<string, NodeStreamableHTTPServerTransport>()

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin
    if (origin) {
      if (!isOriginAllowed(origin, req.headers.host)) {
        sendJson(res, 403, { error: 'origin_not_allowed' })
        return
      }
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS)
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS)
    res.setHeader('X-Content-Type-Options', 'nosniff')

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }

    const pathname = req.url ? new URL(req.url, 'http://localhost').pathname : '/'
    if (pathname === '/health') {
      sendJson(res, 200, { status: 'ok', app: 'ai-architect-mcp' })
      return
    }

    if (pathname !== '/mcp') {
      sendJson(res, 404, { error: 'not_found' })
      return
    }

    const sessionId = headerValue(req.headers['mcp-session-id'])
    let transport = sessionId ? transports.get(sessionId) : undefined

    if (!transport && req.method === 'POST' && !sessionId) {
      let createdTransport: NodeStreamableHTTPServerTransport
      createdTransport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, createdTransport)
        },
      })
      createdTransport.onclose = () => {
        const id = createdTransport.sessionId
        if (id) transports.delete(id)
      }
      await createMcpServer().connect(createdTransport)
      transport = createdTransport
    }

    if (!transport) {
      if (req.method === 'GET' && !sessionId) {
        res.setHeader('Allow', 'POST')
        sendJson(res, 405, { error: 'session_required' })
        return
      }
      sendJson(res, 400, { error: 'invalid_session' })
      return
    }

    await transport.handleRequest(req, res)
    if (!transport.sessionId) {
      await transport.close()
    }
  }

  const httpServer = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[ai-architect-mcp] http transport error:', err)
      if (!res.writableEnded) {
        try {
          res.writeHead(500).end()
        } catch {
          // Response already partially sent.
        }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      httpServer.off('error', onError)
      resolve()
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    httpServer.listen(port, host)
  })

  const address = httpServer.address()
  const boundPort = typeof address === 'object' && address !== null ? address.port : port

  return {
    host,
    port: boundPort,
    close: async () => {
      await Promise.all([...transports.values()].map((t) => t.close()))
      transports.clear()
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    },
  }
}

function isOriginAllowed(origin: string, requestHost: string | undefined): boolean {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const hostname = parsed.hostname.toLowerCase()
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  ) {
    return true
  }
  if (!requestHost) return false
  const normalized = `${parsed.protocol}//${parsed.host}`.toLowerCase()
  return (
    normalized === `http://${requestHost.toLowerCase()}` ||
    normalized === `https://${requestHost.toLowerCase()}`
  )
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (!res.hasHeader('Content-Type')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
  }
  res.writeHead(status).end(JSON.stringify(payload))
}
