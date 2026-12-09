import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { demoData } from '../src/seed'
import type { CoachInbox, PlannedWorkout } from '../api/_lib/plans.js'

// In-memory stand-in for the private Blob store, with the four calls the coach
// storage uses. Every write is recorded, so a test can prove what was touched.
const store = new Map<string, string>()
const writes: string[] = []
vi.mock('@vercel/blob', () => ({
  put: vi.fn(async (pathname: string, body: string, o: unknown) => {
    expect(o).toMatchObject({ access: 'private', allowOverwrite: true, addRandomSuffix: false })
    writes.push('put ' + pathname)
    store.set(pathname, body)
    return { pathname }
  }),
  get: vi.fn(async (pathname: string, o: unknown) => {
    expect(o).toEqual({ access: 'private', useCache: false })
    const body = store.get(pathname)
    return body === undefined ? null : { statusCode: 200, stream: new Response(body).body, blob: {} }
  }),
  list: vi.fn(async ({ prefix }: { prefix: string }) => ({
    blobs: [...store.keys()].filter(k => k.startsWith(prefix)).map(pathname => ({ pathname })),
    hasMore: false,
  })),
  del: vi.fn(async (pathname: string) => {
    writes.push('del ' + pathname)
    store.delete(pathname)
  }),
}))

const mcp = await import('../api/mcp.js')
const phone = await import('../api/coach.js')
const progress = await import('../api/progress.js')
const rest = await import('../api/report.js')
const { sessionFromPlan } = await import('../src/coach')

const ORIGIN = 'https://w.test'
const LOG = 'progress/latest.json'
const KEY = '0123456789abcdef0123456789abcdef'
// One fixed dataset: demoData() makes fresh ids on every call.
const DATA = demoData()
const fresh = () => structuredClone(DATA)

// The phone uploads the log the normal way, which claims it for KEY.
async function sync(data = fresh()) {
  const res = await progress.PUT(
    new Request(ORIGIN + '/api/progress', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify(data),
    })
  )
  expect(res.status).toBe(200)
}

const asPhone = (method: 'GET' | 'POST', body?: unknown, key = KEY) =>
  phone[method](
    new Request(ORIGIN + '/api/coach', {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: body ? JSON.stringify(body) : undefined,
    })
  )

async function newCoach(scope: 'read' | 'plan' = 'plan', name = 'Test coach') {
  const res = await asPhone('POST', { action: 'createCoach', name, scope })
  expect(res.status).toBe(200)
  return (await res.json()) as { coach: { id: string; name: string }; url: string }
}

// A real MCP client pointed at a connector URL, with fetch routed into the handler.
async function connect(url: string) {
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init)
    return req.method === 'POST' ? mcp.POST(req) : mcp.GET(req)
  }
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: fetchImpl as typeof fetch }))
  return client
}

type Result = { content: { text: string }[]; isError?: boolean }
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as Result
const textOf = (r: Result) => r.content[0].text
const idIn = (r: Result) => /\(id (p[a-f0-9]+)\)/.exec(textOf(r))![1]
const inbox = async () => (await (await asPhone('GET')).json()) as CoachInbox

const lib = DATA.exercises
const setsReps = lib.filter(e => e.goal.kind === 'setsreps')
const WORKOUT = {
  name: 'Heavy day',
  notes: 'Leave one rep in reserve.',
  exercises: [
    { exercise: setsReps[0].id, weight: 185, sets: 3, reps: 5, note: 'Pause at the bottom' },
    { exercise: setsReps[1].name, weight: 40 },
  ],
}

beforeEach(async () => {
  store.clear()
  await sync()
  writes.length = 0
})

describe('coach links', () => {
  it('are made by the phone only, and the token is never stored', async () => {
    expect((await asPhone('GET', undefined, 'ffffffffffffffffffffffffffffffff')).status).toBe(401)
    expect((await asPhone('POST', { action: 'createCoach', name: 'x', scope: 'plan' }, 'ffffffffffffffffffffffffffffffff')).status).toBe(401)
    expect((await phone.GET(new Request(ORIGIN + '/api/coach'))).status).toBe(401)

    const { url, coach } = await newCoach()
    const token = url.split('/').pop()!
    expect(url).toMatch(/^https:\/\/w\.test\/api\/mcp\/wt_[a-f0-9]{48}$/)
    for (const [path, body] of store) {
      expect(path).not.toContain(token)
      expect(body).not.toContain(token)
    }
    expect((await inbox()).coaches).toEqual([expect.objectContaining({ id: coach.id, name: 'Test coach', scope: 'plan' })])
    expect((await asPhone('POST', { action: 'createCoach', name: '', scope: 'plan' })).status).toBe(400)
    expect((await asPhone('POST', { action: 'createCoach', name: 'x', scope: 'admin' })).status).toBe(400)
  })

  it('a coach link cannot call the phone endpoint', async () => {
    const { url } = await newCoach()
    expect((await asPhone('GET', undefined, url.split('/').pop()!)).status).toBe(401)
  })

  it('give write tools to a plan coach only', async () => {
    const names = async (url: string) => (await (await connect(url)).listTools()).tools.map(t => t.name).sort()
    const open = await names(ORIGIN + '/api/mcp')
    const reader = await names((await newCoach('read')).url)
    const planner = await names((await newCoach('plan')).url)
    const WRITE = ['add_exercise', 'cancel_planned_workout', 'create_planned_workout', 'update_planned_workout']
    expect(open).toEqual(reader)
    for (const w of WRITE) {
      expect(reader).not.toContain(w)
      expect(planner).toContain(w)
    }
    // Exactly these four can write, and none of them takes a session: history has no write path here.
    const c = await connect((await newCoach('plan')).url)
    const writers = (await c.listTools()).tools.filter(t => !t.annotations?.readOnlyHint)
    expect(writers.map(t => t.name).sort()).toEqual(WRITE)
    for (const t of writers) expect(JSON.stringify(t.inputSchema)).not.toMatch(/session/i)
  })

  it('work through the ?coach= rewrite as well as the path', async () => {
    const { url } = await newCoach()
    const c = await connect(`${ORIGIN}/api/mcp?coach=${url.split('/').pop()}`)
    expect((await c.listTools()).tools.map(t => t.name)).toContain('create_planned_workout')
  })

  it('stop working the moment they are revoked, and a wrong one never works', async () => {
    const post = (url: string) =>
      mcp.POST(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
      )
    const { url, coach } = await newCoach()
    expect((await post(url)).status).toBe(200)
    expect((await post(ORIGIN + '/api/mcp/wt_' + '0'.repeat(48))).status).toBe(403)
    expect((await post(ORIGIN + '/api/mcp/nonsense')).status).toBe(403)
    expect((await asPhone('POST', { action: 'revokeCoach', id: coach.id })).status).toBe(200)
    const res = await post(url)
    expect(res.status).toBe(403)
    expect((await res.json()).error.message).toMatch(/revoked/)
    expect((await inbox()).coaches).toEqual([])
  })
})

describe('open links', () => {
  it('stay on until the owner turns them off; coach links keep working', async () => {
    const post = (url: string) =>
      mcp.POST(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
      )
    const { url } = await newCoach('read')
    const readers = () =>
      Promise.all([
        post(ORIGIN + '/api/mcp'),
        progress.GET(new Request(ORIGIN + '/live/t1/progress.json')),
        progress.GET(new Request(ORIGIN + '/live/t1/progress.md')),
        rest.GET(new Request(ORIGIN + '/api/report')),
        rest.GET(new Request(ORIGIN + '/api/report/export')),
      ])
    expect((await readers()).map(r => r.status)).toEqual([200, 200, 200, 200, 200])

    expect((await asPhone('POST', { action: 'setPublicRead', value: false })).status).toBe(200)
    expect((await inbox()).publicRead).toBe(false)
    const closed = await readers()
    expect(closed.map(r => r.status)).toEqual([403, 403, 403, 403, 403])
    for (const r of closed) expect(await r.text()).not.toContain(lib[0].name)
    expect((await post(url)).status).toBe(200)
    const c = await connect(url)
    expect(textOf(await call(c, 'get_progress_report'))).toContain('# Workout progress report')
    // The phone can still upload while the log is private.
    await sync()

    await asPhone('POST', { action: 'setPublicRead', value: true })
    expect((await readers()).map(r => r.status)).toEqual([200, 200, 200, 200, 200])
  })
})

describe('queueing workouts', () => {
  it('lists the library with ids', async () => {
    const c = await connect((await newCoach('read')).url)
    const out = JSON.parse(textOf(await call(c, 'list_exercises')))
    expect(out.exercises).toHaveLength(lib.length)
    expect(out.exercises[0]).toMatchObject({ id: lib[0].id, name: lib[0].name })
  })

  it('puts a plan in the phone inbox with the targets it was given', async () => {
    const { url, coach } = await newCoach()
    const c = await connect(url)
    const made = await call(c, 'create_planned_workout', { ...WORKOUT, date: new Date().toISOString().slice(0, 10) })
    expect(made.isError).toBeFalsy()
    expect(textOf(made)).toMatch(/^Queued\./)

    const { plans } = await inbox()
    expect(plans).toHaveLength(1)
    const plan = plans[0]
    expect(plan).toMatchObject({ name: 'Heavy day', status: 'planned', coachId: coach.id, coachName: 'Test coach', notes: 'Leave one rep in reserve.' })
    expect(plan.items[0]).toMatchObject({ exerciseId: setsReps[0].id, name: setsReps[0].name, weight: 185, sets: 3, reps: 5, note: 'Pause at the bottom' })
    // Left out: falls back to the exercise's own goal.
    const goal = setsReps[1].goal as { sets: number; reps: number }
    expect(plan.items[1]).toMatchObject({ exerciseId: setsReps[1].id, weight: 40, sets: goal.sets, reps: goal.reps })
    expect(textOf(await call(c, 'list_planned_workouts'))).toContain(`### Heavy day (id ${plan.id})`)
  })

  it('does not queue the same workout twice', async () => {
    const c = await connect((await newCoach()).url)
    const first = await call(c, 'create_planned_workout', WORKOUT)
    const again = await call(c, 'create_planned_workout', WORKOUT)
    expect(textOf(again)).toMatch(/already queued/)
    expect(idIn(again)).toBe(idIn(first))
    await call(c, 'create_planned_workout', { ...WORKOUT, name: 'A', idempotency_key: 'k1' })
    await call(c, 'create_planned_workout', { ...WORKOUT, name: 'A (retry)', idempotency_key: 'k1' })
    expect((await inbox()).plans).toHaveLength(2)
    // Once the first is out of the queue, the same workout can be queued again.
    await call(c, 'cancel_planned_workout', { id: idIn(first) })
    const third = await call(c, 'create_planned_workout', WORKOUT)
    expect(textOf(third)).toMatch(/^Queued\./)
    expect(idIn(third)).not.toBe(idIn(first))
    expect((await inbox()).plans).toHaveLength(2)
  })

  it('explains a bad request instead of queueing it', async () => {
    const c = await connect((await newCoach()).url)
    const bad = async (args: Record<string, unknown>, why: RegExp) => {
      const r = await call(c, 'create_planned_workout', args)
      expect(r.isError).toBe(true)
      expect(textOf(r)).toMatch(why)
    }
    await bad({ name: 'x', exercises: [{ exercise: 'Underwater basket weaving' }] }, /No exercise called/)
    await bad({ ...WORKOUT, date: '2020-01-01' }, /in the past/)
    await bad({ ...WORKOUT, date: '2027-02-30' }, /not a real date/)
    await bad({ ...WORKOUT, date: 'tomorrow' }, /YYYY-MM-DD/)
    await bad({ name: 'x', exercises: [{ exercise: setsReps[0].id, sets: 500 }] }, /sets|too_big|500/i)
    await bad({ name: 'x', exercises: [] }, /exercise|too_small|at least/i)
    expect((await inbox()).plans).toEqual([])
  })

  it('caps how many can wait in the queue', async () => {
    const c = await connect((await newCoach()).url)
    for (let i = 0; i < 40; i++) await call(c, 'create_planned_workout', { ...WORKOUT, name: 'W' + i })
    const over = await call(c, 'create_planned_workout', { ...WORKOUT, name: 'One too many' })
    expect(over.isError).toBe(true)
    expect((await inbox()).plans).toHaveLength(40)
  })

  it('lets a coach change or cancel a plan only until it is started', async () => {
    const c = await connect((await newCoach()).url)
    const id = idIn(await call(c, 'create_planned_workout', WORKOUT))
    const upd = await call(c, 'update_planned_workout', { id, name: 'Lighter day', exercises: [{ exercise: setsReps[2].id, weight: 95, sets: 4, reps: 8 }] })
    expect(upd.isError).toBeFalsy()
    let plan = (await inbox()).plans[0]
    expect(plan).toMatchObject({ id, name: 'Lighter day', notes: 'Leave one rep in reserve.', updatedBy: 'Test coach' })
    expect(plan.items).toHaveLength(1)

    await asPhone('POST', { action: 'planStatus', id, status: 'started', sessionId: 'sess1' })
    plan = (await inbox()).plans[0]
    expect(plan).toMatchObject({ status: 'started', sessionId: 'sess1' })
    expect((await call(c, 'update_planned_workout', { id, name: 'Nope' })).isError).toBe(true)
    expect((await call(c, 'cancel_planned_workout', { id })).isError).toBe(true)
    expect((await inbox()).plans[0].name).toBe('Lighter day')

    await asPhone('POST', { action: 'planStatus', id, status: 'done', sessionId: 'sess1' })
    expect((await inbox()).plans).toEqual([])
    expect(textOf(await call(c, 'list_planned_workouts', { include_past: true }))).toMatch(/Lighter day[^\n]*\n[^\n]*completed/)
    expect((await call(c, 'update_planned_workout', { id: 'nosuchplan', name: 'x' })).isError).toBe(true)
  })

  it('a discarded session puts its plan back in the queue', async () => {
    const c = await connect((await newCoach()).url)
    const id = idIn(await call(c, 'create_planned_workout', WORKOUT))
    await asPhone('POST', { action: 'planStatus', id, status: 'started', sessionId: 'sess1' })
    await asPhone('POST', { action: 'planStatus', id, status: 'planned' })
    const plan = (await inbox()).plans[0]
    expect(plan.status).toBe('planned')
    expect(plan.sessionId).toBeUndefined()
  })

  it('the phone can dismiss a plan, but cannot write its content or forge a cancel', async () => {
    const c = await connect((await newCoach()).url)
    const id = idIn(await call(c, 'create_planned_workout', WORKOUT))
    expect((await asPhone('POST', { action: 'planStatus', id, status: 'cancelled' })).status).toBe(400)
    expect((await asPhone('POST', { action: 'planStatus', id: '../../progress/latest', status: 'done' })).status).toBe(400)
    await asPhone('POST', { action: 'planStatus', id, status: 'dismissed', name: 'Hacked', items: [] })
    expect((await inbox()).plans).toEqual([])
    expect(textOf(await call(c, 'list_planned_workouts', { include_past: true }))).toMatch(/Heavy day[^\n]*\n[^\n]*dismissed by the owner/)
    // A plan lives in exactly one place.
    expect([...store.keys()].filter(k => k.includes(id))).toEqual([`coach/plans-archive/${id}.json`])
  })
})

describe('adding exercises', () => {
  it('adds only what the library lacks, and the phone takes it in', async () => {
    const c = await connect((await newCoach()).url)
    const dup = await call(c, 'add_exercise', { name: lib[0].name.toUpperCase(), type: 'barbell', muscle_group: 'Legs' })
    expect(textOf(dup)).toMatch(/already in the library/)
    expect((await inbox()).exercises).toEqual([])

    const added = await call(c, 'add_exercise', { name: 'Zercher Carry', type: 'barbell', muscle_group: 'Core', sets: 4, reps: 6 })
    expect(added.isError).toBeFalsy()
    const pending = (await inbox()).exercises
    expect(pending).toHaveLength(1)
    const ex = pending[0].exercise
    expect(ex).toMatchObject({ name: 'Zercher Carry', type: 'barbell', muscleGroup: 'Core', goal: { kind: 'setsreps', sets: 4, reps: 6 } })

    // Usable in a plan straight away, before the phone has seen it.
    const made = await call(c, 'create_planned_workout', { name: 'Carry day', exercises: [{ exercise: 'Zercher Carry', weight: 135 }] })
    expect(made.isError).toBeFalsy()
    expect((await inbox()).plans[0].items[0]).toMatchObject({ exerciseId: ex.id, sets: 4, reps: 6 })
    expect((await call(c, 'add_exercise', { name: 'zercher carry', type: 'barbell', muscle_group: 'Core' })).content[0].text).toMatch(/already in the library/)

    // The phone adds it to its library, uploads, then clears it.
    const data = fresh()
    data.exercises.push(ex)
    await sync(data)
    await asPhone('POST', { action: 'ackExercises', ids: [ex.id] })
    expect((await inbox()).exercises).toEqual([])
    const listed = JSON.parse(textOf(await call(c, 'list_exercises'))).exercises
    expect(listed.filter((e: { name: string }) => e.name === 'Zercher Carry')).toHaveLength(1)
  })

  it('asks before adding a near-duplicate', async () => {
    const c = await connect((await newCoach()).url)
    const word = lib[0].name.split(' ').pop()!
    const near = await call(c, 'add_exercise', { name: word, type: 'barbell', muscle_group: 'Legs' })
    if (word.length >= 3 && word !== lib[0].name) {
      expect(near.isError).toBe(true)
      expect(textOf(near)).toMatch(/Similar exercises already exist/)
      expect((await call(c, 'add_exercise', { name: word, type: 'barbell', muscle_group: 'Legs', allow_similar: true })).isError).toBeFalsy()
    }
  })
})

describe('the workout log', () => {
  it('is byte-for-byte untouched by everything a coach and the coach endpoint can do', async () => {
    const before = store.get(LOG)!
    const { url, coach } = await newCoach()
    const c = await connect(url)
    const reader = await connect((await newCoach('read', 'Reader')).url)

    const id = idIn(await call(c, 'create_planned_workout', WORKOUT))
    await call(c, 'create_planned_workout', { ...WORKOUT, name: 'Second' })
    await call(c, 'update_planned_workout', { id, name: 'Renamed', date: '' })
    await call(c, 'add_exercise', { name: 'Zercher Carry', type: 'barbell', muscle_group: 'Core' })
    await call(c, 'cancel_planned_workout', { id })
    for (const client of [c, reader]) {
      for (const t of (await client.listTools()).tools) {
        // Every tool, called with hostile arguments, including ones aimed at the log.
        await client
          .callTool({ name: t.name, arguments: { id: LOG, exercise: LOG, name: LOG, query: 'x', type: 'barbell', muscle_group: 'Legs', exercises: [{ exercise: LOG }] } })
          .catch(() => {})
      }
    }
    const second = (await inbox()).plans[0].id
    await asPhone('POST', { action: 'planStatus', id: second, status: 'started', sessionId: DATA.sessions[0].id })
    await asPhone('POST', { action: 'planStatus', id: second, status: 'done' })
    await asPhone('POST', { action: 'ackExercises', ids: ['progress', 'latest', LOG] })
    await asPhone('POST', { action: 'setPublicRead', value: false })
    await asPhone('POST', { action: 'revokeCoach', id: coach.id })
    await asPhone('POST', { action: 'revokeCoach', id: 'latest' })

    expect(store.get(LOG)).toBe(before)
    expect(writes.length).toBeGreaterThan(8)
    // Not one write or delete landed outside coach/.
    expect(writes.filter(w => !/^(put|del) coach\//.test(w))).toEqual([])
  })
})

describe('starting a plan on the phone', () => {
  const plan = (over: Partial<PlannedWorkout> = {}): PlannedWorkout => ({
    id: 'p1',
    name: 'Heavy day',
    date: null,
    notes: 'Leave one rep in reserve.',
    status: 'planned',
    coachId: 'k1',
    coachName: 'Test coach',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    items: [
      { exerciseId: setsReps[0].id, name: setsReps[0].name, type: setsReps[0].type, muscleGroup: setsReps[0].muscleGroup, goalKind: 'setsreps', weight: 185, sets: 3, reps: 5, note: 'Pause' },
      { exerciseId: 'cnew', name: 'Plank', type: 'calisthenics', muscleGroup: 'Core', goalKind: 'interval', weight: 0, sets: 3, reps: 1, intervalSpec: { activeSec: 45, restSec: 30, intervals: 3 } },
    ],
    ...over,
  })

  it('becomes an ordinary unfinished session carrying the coach targets', () => {
    const data = fresh()
    const { session, missing } = sessionFromPlan(data, plan(), 1234)
    expect(session).toMatchObject({ workoutId: '', workoutName: 'Heavy day', finished: false, startedAt: 1234, notes: '', planId: 'p1', coachName: 'Test coach', coachNote: 'Leave one rep in reserve.' })
    expect(session.entries[0]).toEqual({ exerciseId: setsReps[0].id, goalKind: 'setsreps', weight: 185, targetSets: 3, targetReps: 5, reps: [null, null, null], coachNote: 'Pause' })
    expect(session.entries[1]).toEqual({ exerciseId: 'cnew', goalKind: 'interval', weight: 0, targetSets: 3, targetReps: 1, reps: [null, null, null], intervalSpec: { activeSec: 45, restSec: 30, intervals: 3 } })
    // An exercise the phone does not have is rebuilt from the plan, with the same id.
    expect(missing).toEqual([{ id: 'cnew', name: 'Plank', type: 'calisthenics', muscleGroup: 'Core', goal: { kind: 'interval', activeSec: 45, restSec: 30, intervals: 3 } }])
    // Building it changes nothing already logged.
    expect(data).toEqual(DATA)
  })
})
