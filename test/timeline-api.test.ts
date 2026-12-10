// The timeline through the real MCP server and the Custom GPT endpoint, with the
// same blob stand-in as agent-api.test.ts (kept in its own file so the two can
// change independently).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { demoData } from '../src/seed'
import type { AppData } from '../src/types'

const store = new Map<string, string>()
vi.mock('@vercel/blob', () => ({
  put: vi.fn(),
  get: vi.fn(async (pathname: string) => {
    const body = store.get(pathname)
    return body === undefined ? null : { statusCode: 200, stream: new Response(body).body, blob: {} }
  }),
}))

const mcp = await import('../api/mcp.js')
const rest = await import('../api/report.js')

const SYNCED = '2026-11-16T22:22:56.000Z'
const sync = (data: AppData) => store.set('progress/latest.json', JSON.stringify({ syncedAt: SYNCED, data }))

beforeEach(() => store.clear())

async function connect() {
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init)
    const h = req.method === 'POST' ? mcp.POST : req.method === 'DELETE' ? mcp.DELETE : mcp.GET
    return h(req)
  }
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL('https://w.test/api/mcp'), { fetch: fetchImpl as typeof fetch }))
  return client
}

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0].text

// Demo history plus one session logged with real clocks an hour ago.
function withTimedSession(): AppData {
  const d = demoData()
  const now = Date.now()
  const ex = d.exercises[0]
  d.sessions.push({
    id: 'timed',
    workoutId: '',
    workoutName: '',
    date: new Date(now - 3600_000).toISOString().slice(0, 10),
    startedAt: now - 3600_000,
    endedAt: now - 1800_000,
    tz: 'America/Chicago',
    utcOffsetMin: -360,
    finished: true,
    entries: [{ exerciseId: ex.id, goalKind: 'setsreps', weight: 100, targetSets: 2, targetReps: 5, reps: [5, 5], setTimes: [now - 3000_000, now - 2700_000] }],
    notes: '',
  })
  return d
}

describe('get_workout_timeline', () => {
  it('returns the timeline JSON with freshness', async () => {
    sync(withTimedSession())
    const c = await connect()
    const r = JSON.parse(textOf(await c.callTool({ name: 'get_workout_timeline', arguments: { sessions: 2 } })))
    expect(r.lastSyncedAt).toBe(SYNCED)
    expect(r.howToRead.length).toBeGreaterThan(0)
    expect(r.sessions[0]).toMatchObject({ id: 'timed', clock: 'timed', timedSets: 2, tzSource: 'recorded' })
    expect(r.sessions[0].sets[0].local).toMatch(/-06:00$/)
    expect(r.sessions[1].clock).toBe('start only')
  })

  it('reports a malformed date as a tool error', async () => {
    sync(demoData())
    const c = await connect()
    const r = await c.callTool({ name: 'get_workout_timeline', arguments: { date: 'last tuesday' } })
    expect(r.isError).toBe(true)
    expect(JSON.parse(textOf(r)).error).toMatch(/YYYY-MM-DD/)
  })
})

describe('GET /api/report/timeline', () => {
  const at = (path: string) => rest.GET(new Request('https://w.test' + path))

  it('serves the timeline compactly, uncached', async () => {
    sync(withTimedSession())
    const res = await at('/api/report/timeline?sessions=1')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.text()
    expect(body).not.toContain('\n')
    const r = JSON.parse(body)
    expect(r.sessions).toHaveLength(1)
    expect(r.sessions[0].id).toBe('timed')
  })

  it('accepts a date range and rejects a bad date with 400', async () => {
    sync(withTimedSession())
    const r = await (await at('/api/report/timeline?from=2000-01-01')).json()
    expect(r.selection).toEqual({ from: '2000-01-01', to: 'latest' })
    expect((await at('/api/report/timeline?date=2026-02-30')).status).toBe(400)
    expect((await at('/api/report?view=timeline&to=nope')).status).toBe(400)
  })
})
