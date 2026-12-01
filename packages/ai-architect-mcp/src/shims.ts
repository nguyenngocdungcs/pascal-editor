/**
 * Node/Bun compatibility shims for `@pascal-app/core`.
 *
 * `@pascal-app/core` calls `requestAnimationFrame` when loaded.
 * This file MUST be imported FIRST in any entrypoint before any import
 * from `@pascal-app/core` or `@pascal-app/mcp`.
 */

type RafCallback = (timestamp: number) => void

type GlobalWithRaf = typeof globalThis & {
  requestAnimationFrame?: (cb: RafCallback) => number
  cancelAnimationFrame?: (id: number) => void
}

const g = globalThis as GlobalWithRaf

if (typeof g.requestAnimationFrame === 'undefined') {
  g.requestAnimationFrame = (cb: RafCallback): number => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    return setTimeout(() => cb(now), 0) as unknown as number
  }
}

if (typeof g.cancelAnimationFrame === 'undefined') {
  g.cancelAnimationFrame = (id: number): void => {
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
  }
}
