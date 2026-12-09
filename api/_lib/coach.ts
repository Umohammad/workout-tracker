// Storage for everything a coach can write, and the two ways in: a coach link
// (for an AI assistant) and the sync key (for the owner's phone).
//
// It all lives beside the workout log in the same private Blob store, but in
// its own files under coach/. The log itself (progress/latest.json) is only
// ever READ from here. One file per record, so two writers never have to
// rewrite a shared file and nothing is lost when a coach and the phone act at
// the same moment.
//
//   coach/tokens/<sha256 of token>.json   one per coach link; the token itself is never stored
//   coach/access.json                     { publicRead } — whether the open, link-only reads still work
//   coach/plans/<id>.json                 planned workouts that are queued or in progress
//   coach/plans-archive/<id>.json         finished, cancelled and dismissed ones
//   coach/exercises/<id>.json             exercises a coach added, until the phone takes them in
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { del, get, list, put } from '@vercel/blob'
import type { Exercise } from '../../src/types.js'
import { isOpen, type CoachInfo, type CoachScope, type PendingExercise, type PlannedWorkout } from './plans.js'
import { readStored } from './store.js'

const READ = { access: 'private', useCache: false } as const
const WRITE = { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' } as const

const TOKENS = 'coach/tokens/'
const ACCESS = 'coach/access.json'
const PLANS = 'coach/plans/'
const ARCHIVE = 'coach/plans-archive/'
const EXERCISES = 'coach/exercises/'

async function readJson<T>(pathname: string): Promise<T | null> {
  const res = await get(pathname, READ)
  if (!res || res.statusCode !== 200) return null
  return (await new Response(res.stream).json()) as T
}

const writeJson = (pathname: string, value: unknown) => put(pathname, JSON.stringify(value), WRITE)

async function readAll<T>(prefix: string, limit = 1000): Promise<{ pathname: string; value: T }[]> {
  const { blobs } = await list({ prefix, limit })
  const out: { pathname: string; value: T }[] = []
  await Promise.all(
    blobs.map(async b => {
      const value = await readJson<T>(b.pathname)
      if (value !== null) out.push({ pathname: b.pathname, value })
    })
  )
  return out
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))

// Ids end up in file names, and some arrive from the phone: letters and digits only.
export const isId = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9]{4,48}$/.test(v)
export const newId = (prefix: string) => prefix + randomBytes(8).toString('hex')

// ---------- the owner (the phone) ----------

// The phone proves itself with the sync key it already uploads the log with:
// the key whose hash claimed the log, or SYNC_TOKEN as the recovery path.
export async function isOwner(request: Request): Promise<boolean> {
  const auth = request.headers.get('authorization')
  const key = auth?.startsWith('Bearer ') ? auth.slice(7) : ''
  if (key.length < 16) return false
  const hash = sha256(key)
  const recovery = process.env.SYNC_TOKEN
  if (recovery && sameHash(hash, sha256(recovery))) return true
  const stored = await readStored()
  return !!stored?.keyHash && sameHash(hash, stored.keyHash)
}

// ---------- coach links ----------

const TOKEN_RE = /^wt_[a-f0-9]{48}$/

// The token is shown to the owner once, inside the connector URL, and only its
// hash is kept: reading the store never yields a working link.
export async function createCoach(name: string, scope: CoachScope): Promise<{ coach: CoachInfo; token: string }> {
  const token = 'wt_' + randomBytes(24).toString('hex')
  const coach: CoachInfo = { id: newId('k'), name, scope, createdAt: new Date().toISOString() }
  await writeJson(TOKENS + sha256(token) + '.json', coach)
  return { coach, token }
}

export async function findCoach(token: string): Promise<CoachInfo | null> {
  if (!TOKEN_RE.test(token)) return null
  return readJson<CoachInfo>(TOKENS + sha256(token) + '.json')
}

export async function listCoaches(): Promise<CoachInfo[]> {
  const all = await readAll<CoachInfo>(TOKENS)
  return all.map(r => r.value).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// Deleting the file is the revocation: the link stops resolving at once.
export async function revokeCoach(id: string): Promise<boolean> {
  const all = await readAll<CoachInfo>(TOKENS)
  const hit = all.find(r => r.value.id === id)
  if (!hit) return false
  await del(hit.pathname)
  return true
}

// ---------- open reads ----------

// The original link-only reads (/progress, /live, /api/report, and /api/mcp
// without a coach link) stay on until the owner turns them off, so nothing
// that already works breaks on the day this ships.
export async function publicReadAllowed(): Promise<boolean> {
  const access = await readJson<{ publicRead?: boolean }>(ACCESS)
  return access?.publicRead !== false
}

export const setPublicRead = (publicRead: boolean) => writeJson(ACCESS, { publicRead, updatedAt: new Date().toISOString() })

export const PRIVATE =
  'This workout log is private. Its owner has turned off open links; use a coach link from the app (Settings → AI access → Coaches).'

// ---------- plans ----------

export async function getPlan(id: string): Promise<PlannedWorkout | null> {
  if (!isId(id)) return null
  return (await readJson<PlannedWorkout>(PLANS + id + '.json')) ?? (await readJson<PlannedWorkout>(ARCHIVE + id + '.json'))
}

// Queued and in-progress plans, soonest first; undated ones lead, since they
// mean "next time you train".
export async function listOpenPlans(): Promise<PlannedWorkout[]> {
  const all = await readAll<PlannedWorkout>(PLANS)
  return all
    .map(r => r.value)
    .filter(isOpen)
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.createdAt.localeCompare(b.createdAt))
}

export async function listPastPlans(limit = 30): Promise<PlannedWorkout[]> {
  const all = await readAll<PlannedWorkout>(ARCHIVE, 200)
  return all
    .map(r => r.value)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit)
}

// A plan sits with the open ones or in the archive, never both. It is written
// to where it belongs first and only then removed from where it was, so a
// failure half way never loses it. If an archived plan's open copy can't be
// removed it is overwritten instead, so it can't come back as "queued".
export async function savePlan(plan: PlannedWorkout): Promise<void> {
  const file = plan.id + '.json'
  if (isOpen(plan)) {
    await writeJson(PLANS + file, plan)
    await del(ARCHIVE + file)
    return
  }
  await writeJson(ARCHIVE + file, plan)
  try {
    await del(PLANS + file)
  } catch {
    await writeJson(PLANS + file, plan)
  }
}

// The same request twice gives the same id, so a retried tool call finds the
// plan it already made instead of queueing a second copy.
export const planIdFor = (coachId: string, fingerprint: string) => 'p' + sha256(coachId + '\n' + fingerprint).slice(0, 20)

// ---------- exercises a coach added ----------

export async function listPendingExercises(): Promise<PendingExercise[]> {
  const all = await readAll<PendingExercise>(EXERCISES)
  return all.map(r => r.value).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export const savePendingExercise = (p: PendingExercise) => writeJson(EXERCISES + p.exercise.id + '.json', p)

// The phone calls this once the exercises are in its library AND that library
// has been uploaded, so a coach never sees an exercise vanish in between.
export async function clearPendingExercises(ids: string[]): Promise<void> {
  await Promise.all(ids.filter(isId).map(id => del(EXERCISES + id + '.json')))
}

// The library a coach plans against: the phone's, plus anything added by a
// coach that the phone has not picked up yet.
export function withPending(library: Exercise[], pending: PendingExercise[]): Exercise[] {
  const have = new Set(library.map(e => e.id))
  return [...library, ...pending.map(p => p.exercise).filter(e => !have.has(e.id))]
}
