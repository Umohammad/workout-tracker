// The schedule maths behind the interval auto timer. Everything here is pure:
// a run is just a start time and a fixed schedule, and every question about it
// (which phase, how long left, how many rounds are done, when did round k end)
// is answered from the clock. Nothing counts ticks, so a throttled or late
// tick can never drift the timer or log a round twice.

import { SetRow, addSetTo, logRep } from './sessions'

export interface AutoRun {
  startedAt: number // epoch ms the button was pressed
  readySec: number // the "get ready" countdown before the first work interval
  workSec: number
  restSec: number
  rounds: number
}

export type AutoPhase = 'ready' | 'work' | 'rest' | 'done'

export interface AutoState {
  phase: AutoPhase
  // The work interval this phase belongs to, 1-based: the one coming up during
  // GET READY and REST, the one under way during WORK. Equals `rounds` when done.
  round: number
  msLeft: number // in the current phase
  phaseMs: number // full length of the current phase
  completed: number // work intervals finished so far
}

export const READY_SEC = 5
// A tick that lands more than this long after the last one means the page was
// frozen (phone locked, app in the background): no cue could have sounded, so
// the run is not trusted past the last tick that did run.
export const STALL_MS = 20_000
// A cue that is older than this when a tick finally notices it is stale (the
// tick was late) and is skipped rather than played out of time.
export const CUE_FRESH_MS = 1_000

export const FALLBACK_SPEC = { activeSec: 60, restSec: 60, intervals: 3 }

// Clamp a spec into a schedule that always moves forward: a zero-length work
// interval would make a run that never logs anything.
export function makeRun(
  spec: { activeSec: number; restSec: number },
  rounds: number,
  startedAt: number,
  readySec = READY_SEC
): AutoRun {
  return {
    startedAt,
    readySec: Math.max(0, Math.round(readySec)),
    workSec: Math.max(1, Math.round(spec.activeSec)),
    restSec: Math.max(0, Math.round(spec.restSec)),
    rounds: Math.max(1, Math.round(rounds)),
  }
}

// How many rounds a run does: the empty circles still waiting in the row, or a
// fresh block of the planned rounds when every circle is already ticked (that
// is how running the timer again logs more).
export function roundsToRun(reps: (number | null)[], planned: number): number {
  const empty = reps.filter(r => r === null).length
  return empty > 0 ? empty : Math.max(1, planned)
}

const S = 1000

export function workStart(run: AutoRun, k: number): number {
  return run.startedAt + (run.readySec + k * (run.workSec + run.restSec)) * S
}

// When round k (0-based) finished its work: the time logged for that round.
export function workEnd(run: AutoRun, k: number): number {
  return workStart(run, k) + run.workSec * S
}

// The whole run, ready countdown included. There is no rest after the last
// round, so a run never lasts longer than this.
export function runLengthMs(run: AutoRun): number {
  return (run.readySec + run.rounds * run.workSec + (run.rounds - 1) * run.restSec) * S
}

export function runEnd(run: AutoRun): number {
  return run.startedAt + runLengthMs(run)
}

// Work intervals whose end has been reached by time t.
export function completedBy(run: AutoRun, t: number): number {
  const into = t - (run.startedAt + run.readySec * S)
  if (into < run.workSec * S) return 0
  const n = Math.floor((into - run.workSec * S) / ((run.workSec + run.restSec) * S)) + 1
  return Math.min(run.rounds, n)
}

export function autoState(run: AutoRun, now: number): AutoState {
  const completed = completedBy(run, now)
  const e = Math.max(0, now - run.startedAt)
  const ready = run.readySec * S
  if (e < ready) return { phase: 'ready', round: 1, msLeft: ready - e, phaseMs: ready, completed }
  const work = run.workSec * S
  const rest = run.restSec * S
  const into = e - ready
  const k = Math.floor(into / (work + rest))
  const within = into - k * (work + rest)
  if (k >= run.rounds || (k === run.rounds - 1 && within >= work)) {
    return { phase: 'done', round: run.rounds, msLeft: 0, phaseMs: 0, completed }
  }
  if (within < work) return { phase: 'work', round: k + 1, msLeft: work - within, phaseMs: work, completed }
  return { phase: 'rest', round: k + 2, msLeft: work + rest - within, phaseMs: rest, completed }
}

// ---------- cues ----------
// The owner is holding weights and not looking at the phone, so sound and
// vibration carry the timer: ticks on the last three seconds of every phase,
// a "go" when work starts, a lower "rest" when it ends, a flourish at the end.

export type Cue = 'tick' | 'go' | 'rest' | 'finish'
export interface CueAt {
  at: number
  cue: Cue
}

const CUE_RANK: Record<Cue, number> = { tick: 0, rest: 1, go: 2, finish: 3 }

export function cueSchedule(run: AutoRun): CueAt[] {
  const byTime = new Map<number, Cue>()
  const put = (at: number, cue: Cue) => {
    const had = byTime.get(at)
    if (!had || CUE_RANK[cue] > CUE_RANK[had]) byTime.set(at, cue)
  }
  // Ticks at 3, 2 and 1 seconds left, but never before the phase began.
  const ticks = (from: number, to: number) => {
    for (let s = 3; s >= 1; s--) if (to - s * S > from) put(to - s * S, 'tick')
  }
  ticks(run.startedAt, workStart(run, 0))
  for (let k = 0; k < run.rounds; k++) {
    const ws = workStart(run, k)
    const we = workEnd(run, k)
    put(ws, 'go')
    ticks(ws, we)
    if (k === run.rounds - 1) put(we, 'finish')
    else if (run.restSec > 0) {
      put(we, 'rest')
      ticks(we, workStart(run, k + 1))
    }
  }
  return [...byTime].map(([at, cue]) => ({ at, cue })).sort((a, b) => a.at - b.at)
}

// The cue to play on a tick that covers (from, to]: the latest one due in that
// window, as long as it is still fresh. A tick never plays a backlog of cues.
export function cueDue(run: AutoRun, from: number, to: number): Cue | null {
  let due: CueAt | null = null
  for (const c of cueSchedule(run)) {
    if (c.at > from && c.at <= to) due = c
  }
  return due && to - due.at <= CUE_FRESH_MS ? due.cue : null
}

// ---------- heartbeat ----------

export function isStalled(lastBeat: number, now: number): boolean {
  return now - lastBeat > STALL_MS
}

// What one tick of a run should do, decided from the clock alone.
//  - stalled: the page was frozen; end the run as of the last heartbeat, with
//    only the rounds whose work had ended by then counted.
//  - done: the schedule is over; every round counts.
//  - running: carry on; `completed` rounds have ended by now.
export type TickDecision =
  | { kind: 'stalled'; completed: number; asOf: number }
  | { kind: 'done'; completed: number }
  | { kind: 'running'; completed: number }

export function decideTick(run: AutoRun, lastBeat: number, now: number): TickDecision {
  if (isStalled(lastBeat, now)) {
    return { kind: 'stalled', completed: completedBy(run, lastBeat), asOf: lastBeat }
  }
  if (now >= runEnd(run)) return { kind: 'done', completed: run.rounds }
  return { kind: 'running', completed: completedBy(run, now) }
}

// ---------- logging ----------

// Log one finished round into a row: the first empty circle gets it, or a new
// circle is added and filled in the same change when none is empty. This runs
// inside the store's functional update, so it always sees the row as it is now
// (hand edits included), never a copy from an earlier render.
export function fillNextRound<T extends SetRow>(row: T, at: number): T {
  let r = row
  let i = r.reps.indexOf(null)
  if (i < 0) {
    r = addSetTo(r)
    i = r.reps.length - 1
  }
  return logRep(r, i, 1, at)
}
