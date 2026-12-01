#!/usr/bin/env bun
// MUST be imported first so requestAnimationFrame is defined before @pascal-app/core loads.
import '../shims'

import { parseArgs } from 'node:util'
import { SceneBridge } from '@pascal-app/mcp'
import { createSceneStore } from '@pascal-app/mcp/storage'
import { createIsolatedSceneRuntime } from '../helpers/scene'
import { createAiArchitectMcpServer, VERSION } from '../server'
import { connectHttp } from '../transports/http'
import { connectStdio } from '../transports/stdio'

const DEFAULT_HTTP_PORT = 3918

const HELP = `ai-architect-mcp — AI Architect MCP server

USAGE:
  ai-architect-mcp [--stdio | --http --port <n>]

OPTIONS:
  --stdio          Use stdio transport (default)
  --http           Use Streamable HTTP transport
  --port <n>       HTTP port (default ${DEFAULT_HTTP_PORT})
  --host <host>    HTTP bind host (default 127.0.0.1)
  --version        Print version
  --help           Print this help
`

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      stdio: { type: 'boolean', default: false },
      http: { type: 'boolean', default: false },
      port: { type: 'string', default: String(DEFAULT_HTTP_PORT) },
      host: { type: 'string', default: '127.0.0.1' },
      help: { type: 'boolean', default: false },
      version: { type: 'boolean', default: false },
    },
  })

  if (values.help) {
    process.stdout.write(HELP)
    process.exit(0)
  }

  if (values.version) {
    process.stdout.write(`${VERSION}\n`)
    process.exit(0)
  }

  const store = await createSceneStore()

  const createServer = () => {
    const bridge = new SceneBridge({ runtime: createIsolatedSceneRuntime() })
    bridge.loadDefault()
    bridge.clearHistory()
    return createAiArchitectMcpServer({ bridge, store })
  }

  if (values.http) {
    const portNum = Number.parseInt(values.port ?? String(DEFAULT_HTTP_PORT), 10)
    if (!Number.isFinite(portNum) || portNum < 0 || portNum > 65_535) {
      throw new Error(`Invalid --port value: ${values.port}`)
    }
    const handle = await connectHttp(createServer, portNum, { host: values.host })
    console.error(
      `[ai-architect-mcp] HTTP server listening on http://${handle.host}:${handle.port}/mcp`,
    )
    const shutdown = async () => {
      try {
        await handle.close()
      } finally {
        process.exit(0)
      }
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  } else {
    connectStdio(createServer)
    console.error('[ai-architect-mcp] stdio server running')
  }
}

main().catch((err) => {
  console.error(
    '[ai-architect-mcp] fatal:',
    err instanceof Error ? (err.stack ?? err.message) : err,
  )
  process.exit(1)
})
