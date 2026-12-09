// /api/coach — the phone's side of coaching. Everything here needs the sync
// key (`Authorization: Bearer <sync key>`), the same credential the phone
// uploads the log with; a coach link cannot call any of it.
//
// GET   the inbox: planned workouts that are queued or in progress, exercises a
//       coach added that the phone has not taken in yet, the coach links that
//       exist, and whether open links are on.
// POST  { action, ... }
//         createCoach   { name, scope }            -> the connector URL, shown once
//         revokeCoach   { id }
//         setPublicRead { value }
//         planStatus    { id, status, sessionId? } the phone reporting what happened to a plan
//         ackExercises  { ids }                    added exercises are now in the phone's library
//
// The phone never sends plan CONTENT here, and a coach never sends a status:
// each side writes only its own half.
import {
  clearPendingExercises,
  createCoach,
  getPlan,
  isId,
  isOwner,
  listCoaches,
  listOpenPlans,
  listPendingExercises,
  publicReadAllowed,
  revokeCoach,
  savePlan,
  setPublicRead,
} from './_lib/coach.js'
import type { CoachInbox, PlanStatus } from './_lib/plans.js'

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS })

const NOT_OWNER = 'Not authorised. Turn on sync on this device first (Settings → AI access).'
const NO_STORAGE = 'Storage is not reachable. Connect a Vercel Blob store to this project.'

async function inbox(): Promise<CoachInbox> {
  const [plans, exercises, coaches, publicRead] = await Promise.all([
    listOpenPlans(),
    listPendingExercises(),
    listCoaches(),
    publicReadAllowed(),
  ])
  return { plans, exercises, coaches, publicRead }
}

export async function GET(request: Request): Promise<Response> {
  try {
    if (!(await isOwner(request))) return json({ error: NOT_OWNER }, 401)
    return json(await inbox())
  } catch (err) {
    console.error('coach inbox failed', err)
    return json({ error: NO_STORAGE }, 503)
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// What the phone may report. 'cancelled' is a coach's word, not the phone's.
const PHONE_STATUSES: PlanStatus[] = ['planned', 'started', 'done', 'dismissed']

export async function POST(request: Request): Promise<Response> {
  try {
    if (!(await isOwner(request))) return json({ error: NOT_OWNER }, 401)
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return json({ error: 'Body must be JSON.' }, 400)
    }
    if (!isObj(body)) return json({ error: 'Body must be a JSON object.' }, 400)

    switch (body.action) {
      case 'createCoach': {
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (name.length < 1 || name.length > 40) return json({ error: 'Give the coach a name of 1 to 40 characters.' }, 400)
        if (body.scope !== 'read' && body.scope !== 'plan') return json({ error: 'scope must be "read" or "plan".' }, 400)
        if ((await listCoaches()).length >= 20) return json({ error: 'There are already 20 coach links. Revoke one first.' }, 400)
        const { coach, token } = await createCoach(name, body.scope)
        console.log(`coach link created: ${coach.name}/${coach.scope} id=${coach.id}`)
        return json({ coach, url: `${new URL(request.url).origin}/api/mcp/${token}` })
      }
      case 'revokeCoach': {
        if (!isId(body.id)) return json({ error: 'Missing coach id.' }, 400)
        const done = await revokeCoach(body.id)
        console.log(`coach link revoked: id=${body.id} found=${done}`)
        return json({ ok: true, revoked: done })
      }
      case 'setPublicRead': {
        if (typeof body.value !== 'boolean') return json({ error: 'value must be true or false.' }, 400)
        await setPublicRead(body.value)
        console.log(`open links turned ${body.value ? 'on' : 'off'}`)
        return json({ ok: true, publicRead: body.value })
      }
      case 'planStatus': {
        const status = body.status as PlanStatus
        if (!isId(body.id) || !PHONE_STATUSES.includes(status)) return json({ error: 'Need a plan id and a status.' }, 400)
        const plan = await getPlan(body.id)
        // Gone is fine: the phone can stop reporting it.
        if (!plan) return json({ ok: true, missing: true })
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 64) : undefined
        const { sessionId: _was, ...rest } = plan
        await savePlan({
          ...rest,
          status,
          // A plan put back in the queue is no longer tied to the session that was discarded.
          ...(status === 'planned' ? {} : sessionId ? { sessionId } : plan.sessionId ? { sessionId: plan.sessionId } : {}),
          updatedAt: new Date().toISOString(),
          updatedBy: 'phone',
        })
        console.log(`plan ${plan.id} ${plan.status} -> ${status} (phone)`)
        return json({ ok: true })
      }
      case 'ackExercises': {
        const ids = Array.isArray(body.ids) ? body.ids.filter(isId) : []
        await clearPendingExercises(ids)
        return json({ ok: true, cleared: ids.length })
      }
      default:
        return json({ error: 'Unknown action.' }, 400)
    }
  } catch (err) {
    console.error('coach action failed', err)
    return json({ error: NO_STORAGE }, 503)
  }
}
