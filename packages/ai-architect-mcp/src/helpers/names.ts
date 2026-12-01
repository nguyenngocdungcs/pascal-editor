/**
 * Case-insensitive name normalization for matching.
 */
export function normalizeName(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * Levenshtein edit distance between two lowercase strings.
 */
function editDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m

  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  let curr = new Array<number>(n + 1).fill(0)

  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost)
    }
    ;[prev, curr] = [curr, prev]
  }
  return prev[n] ?? 0
}

/**
 * Find closest candidate names to `query` (deduplicated, preserving original casing).
 */
export function findClosestNames(
  query: string,
  candidates: readonly string[],
  maxResults = 5,
): string[] {
  const q = normalizeName(query)
  const seen = new Set<string>()
  const unique: string[] = []
  for (const name of candidates) {
    const key = normalizeName(name)
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(name)
    }
  }

  const maxDist = Math.max(3, Math.floor(q.length / 2))
  const scored = unique
    .map((name) => {
      const n = normalizeName(name)
      const isSub = n.includes(q) || q.includes(n)
      const dist = editDistance(q, n)
      return { name, isSub, dist }
    })
    .filter((entry) => entry.isSub || entry.dist <= maxDist)
    .sort((a, b) => {
      if (a.isSub !== b.isSub) return a.isSub ? -1 : 1
      return a.dist - b.dist
    })

  return scored.slice(0, maxResults).map((entry) => entry.name)
}
