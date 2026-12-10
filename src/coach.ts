import { useSyncExternalStore } from 'react'
import { AppData, Exercise, Session, SessionEntry, currentMuscleGroup, todayStr, uid, withCurrentGroups } from './types'
import type { CoachInbox, CoachInfo, CoachScope, PlanStatus, PlannedWorkout } from '../api/_lib/plans.js'
import { pushNow, syncSnapshot } from './sync'
import { localClock } from './sessions'

// The phone's half of coaching. A coach (an AI assistant holding a coach link)
// queues planned workouts on the server; nothing can push into a phone, so the
// phone fetches them here, shows them on Home, and turns one into an ordinary
// session when you tap Start. It reports back only what happened to a plan
// (started, done, dismissed). The log itself still travels the usual way, by
// sync, and no coach can write to it.
//
// The queue is cached in its own storage slot, never inside AppData, so it is
// there in a gym with no signal and stays out of backups and uploads.
const KEY = 'workout-tracker-coach'
const ENDPOINT = '/api/coach'
// Opening the app, switching back to it and coming online can all fire at once.
const MIN_GAP_MS = 20000

interface StatusChange {
  id: string
  status: PlanStatus
  sessionId?: string
}

export interface CoachState {
  plans: PlannedWorkout[]
  // What happened on this phone that the server has not heard yet.
  outbox: StatusChange[]
  // Plans started on THIS device, and the session each became. Only these are
  // followed up, so a second device never re-queues a plan it knows nothing about.
  startedHere: Record<string, string>
  coaches: CoachInfo[]
  publicRead: boolean
  lastPulledAt: number | null
  error: string | null
  busy: boolean
}

function load(): CoachState {
  const empty: CoachState = {
    plans: [],
    outbox: [],
    startedHere: {},
    coaches: [],
    publicRead: true,
    lastPulledAt: null,
    error: null,
    busy: false,
  }
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? { ...empty, ...JSON.parse(raw), busy: false, error: null, lastPulledAt: null } : empty
  } catch {
    return empty
  }
}

let state = load()
const listeners = new Set<() => void>()

function set(patch: Partial<CoachState>) {
  state = { ...state, ...patch }
  const { busy, error, lastPulledAt, ...persist } = state
  try {
    localStorage.setItem(KEY, JSON.stringify(persist))
  } catch {
    // storage full or blocked; the in-memory state still drives the UI
  }
  listeners.forEach(l => l())
}

export function useCoachState(): CoachState {
  return useSyncExternalStore(
    l => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state
  )
}

// The app's data, registered once from App, so the inbox can add an exercise
// or a session without every caller threading the store through.
type Updater = (fn: (d: AppData) => AppData) => void
let ctx: { getData: () => AppData; update: Updater } | null = null

async function call<T>(method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(ENDPOINT, {
    method,
    cache: 'no-store',
    headers: { Authorization: `Bearer ${syncSnapshot().key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const parsed = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok) throw new Error(parsed?.error || `The coach service answered ${res.status}.`)
  if (!parsed) throw new Error('The server sent something unexpected.')
  return parsed
}

function report(change: StatusChange) {
  set({
    outbox: [...state.outbox.filter(c => c.id !== change.id), change],
    plans: state.plans.map(p => (p.id === change.id ? { ...p, status: change.status, sessionId: change.sessionId } : p)),
  })
}

// Follow up the plans started here: a finished session completes its plan, and
// a discarded one puts the plan back in the queue to be started again.
function followUp(data: AppData) {
  for (const [planId, sessionId] of Object.entries(state.startedHere)) {
    const session = data.sessions.find(s => s.id === sessionId)
    if (session && !session.finished) continue
    const { [planId]: _done, ...rest } = state.startedHere
    set({ startedHere: rest })
    report(session ? { id: planId, status: 'done', sessionId } : { id: planId, status: 'planned' })
  }
}

async function flush() {
  for (const change of [...state.outbox]) {
    await call('POST', { action: 'planStatus', ...change })
    set({ outbox: state.outbox.filter(c => c !== change) })
  }
}

// Exercises a coach added join the library here. They are only cleared from
// the server once the library holding them has been uploaded, so the coach
// never sees one disappear in between.
async function takeInExercises(incoming: Exercise[]) {
  if (!incoming.length || !ctx) return
  const data = ctx.getData()
  const have = new Set(data.exercises.map(e => e.id))
  const add = withCurrentGroups({ exercises: incoming }).exercises.filter(e => !have.has(e.id))
  if (add.length) {
    ctx.update(d => ({ ...d, exercises: [...d.exercises, ...add.filter(a => !d.exercises.some(e => e.id === a.id))] }))
  }
  await pushNow({ ...data, exercises: [...data.exercises, ...add] }, { force: true })
  if (syncSnapshot().lastError) return
  await call('POST', { action: 'ackExercises', ids: incoming.map(e => e.id) })
}

export async function refreshCoach(opts: { force?: boolean } = {}): Promise<void> {
  if (!ctx || !syncSnapshot().key || state.busy) return
  if (!opts.force && state.lastPulledAt && Date.now() - state.lastPulledAt < MIN_GAP_MS) return
  set({ busy: true })
  try {
    followUp(ctx.getData())
    await flush()
    const inbox = await call<CoachInbox>('GET')
    await takeInExercises(inbox.exercises.map(p => p.exercise))
    set({
      plans: inbox.plans,
      coaches: inbox.coaches,
      publicRead: inbox.publicRead,
      lastPulledAt: Date.now(),
      error: null,
      busy: false,
    })
  } catch (err) {
    // Offline is the normal case in a gym: keep showing the cached queue.
    set({ busy: false, error: navigator.onLine === false ? null : err instanceof Error ? err.message : 'Could not reach the server.' })
  }
}

// Installed once from App. Returns a cleanup for effects.
export function installCoachTriggers(getData: () => AppData, update: Updater): () => void {
  ctx = { getData, update }
  const onShow = () => {
    if (document.visibilityState === 'visible') void refreshCoach()
  }
  const onOnline = () => void refreshCoach({ force: true })
  document.addEventListener('visibilitychange', onShow)
  window.addEventListener('online', onOnline)
  void refreshCoach()
  return () => {
    document.removeEventListener('visibilitychange', onShow)
    window.removeEventListener('online', onOnline)
    ctx = null
  }
}

// A planned workout as a session: the coach's targets become the session's
// targets, with every set still to do. An exercise the plan uses that is no
// longer in the library is rebuilt from the plan's own copy of it.
export function sessionFromPlan(data: AppData, plan: PlannedWorkout, now = Date.now()): { session: Session; missing: Exercise[] } {
  const have = new Set(data.exercises.map(e => e.id))
  const missing: Exercise[] = []
  const entries = plan.items.map((item): SessionEntry => {
    const interval = item.goalKind === 'interval' && item.intervalSpec ? item.intervalSpec : null
    if (!have.has(item.exerciseId)) {
      have.add(item.exerciseId)
      missing.push({
        id: item.exerciseId,
        name: item.name,
        type: item.type,
        muscleGroup: currentMuscleGroup(item.muscleGroup) as Exercise['muscleGroup'],
        goal: interval ? { kind: 'interval', ...interval } : { kind: 'setsreps', sets: item.sets, reps: item.reps },
        ...(item.perSide === undefined ? {} : { perSide: item.perSide }),
      })
    }
    return {
      exerciseId: item.exerciseId,
      goalKind: interval ? 'interval' : 'setsreps',
      weight: item.weight,
      targetSets: interval ? interval.intervals : item.sets,
      targetReps: interval ? 1 : item.reps,
      reps: Array(interval ? interval.intervals : item.sets).fill(null),
      ...(interval ? { intervalSpec: interval } : {}),
      ...(item.note ? { coachNote: item.note } : {}),
    }
  })
  const session: Session = {
    id: uid(),
    workoutId: '',
    workoutName: plan.name,
    date: todayStr(),
    startedAt: now,
    ...localClock(new Date(now)),
    finished: false,
    entries,
    notes: '',
    planId: plan.id,
    coachName: plan.coachName,
    ...(plan.notes ? { coachNote: plan.notes } : {}),
  }
  return { session, missing }
}

// Works with no signal: the session is created on the phone, and the server
// hears that the plan was started the next time it can be reached.
export function startPlan(plan: PlannedWorkout): string | null {
  if (!ctx) return null
  const { session, missing } = sessionFromPlan(ctx.getData(), plan)
  ctx.update(d => ({
    ...d,
    exercises: [...d.exercises, ...missing.filter(m => !d.exercises.some(e => e.id === m.id))],
    sessions: [...d.sessions, session],
  }))
  set({ startedHere: { ...state.startedHere, [plan.id]: session.id } })
  report({ id: plan.id, status: 'started', sessionId: session.id })
  void flush().catch(() => {})
  return session.id
}

export function dismissPlan(plan: PlannedWorkout) {
  report({ id: plan.id, status: 'dismissed' })
  void flush().catch(() => {})
}

// ---------- coach links (Settings) ----------

export async function createCoachLink(name: string, scope: CoachScope): Promise<string> {
  const made = await call<{ coach: CoachInfo; url: string }>('POST', { action: 'createCoach', name, scope })
  set({ coaches: [...state.coaches, made.coach] })
  return made.url
}

export async function revokeCoachLink(id: string): Promise<void> {
  await call('POST', { action: 'revokeCoach', id })
  set({ coaches: state.coaches.filter(c => c.id !== id) })
}

export async function setOpenLinks(value: boolean): Promise<void> {
  await call('POST', { action: 'setPublicRead', value })
  set({ publicRead: value })
}
