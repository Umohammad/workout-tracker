import {
  AppData,
  DropSet,
  Exercise,
  MUSCLE_GROUPS,
  MuscleGroup,
  Session,
  SessionEntry,
  Workout,
  pinnedFirst,
  sidesFor,
  todayStr,
  uid,
} from './types'

export interface LastLog {
  weight: number
  reps: (number | null)[]
  targetSets: number
  targetReps: number
  drops?: DropSet[]
  date: string
}

// Most recent logged performance of an exercise, for "Last time" hints and
// pre-filling the weight when a new session starts.
export function lastLogFor(data: AppData, exerciseId: string, excludeSessionId?: string): LastLog | null {
  const sorted = [...data.sessions].sort((a, b) => b.startedAt - a.startedAt)
  for (const s of sorted) {
    if (s.id === excludeSessionId) continue
    const e = s.entries.find(en => en.exerciseId === exerciseId && en.reps.some(r => r !== null))
    if (e)
      return {
        weight: e.weight,
        reps: e.reps,
        targetSets: e.targetSets,
        targetReps: e.targetReps,
        ...(e.drops?.length ? { drops: e.drops } : {}),
        date: s.date,
      }
  }
  return null
}

export function makeEntry(data: AppData, exerciseId: string): SessionEntry | null {
  const ex = data.exercises.find(e => e.id === exerciseId)
  if (!ex) return null
  const s = data.settings
  const last = lastLogFor(data, exerciseId)
  const defaultW = ex.type === 'barbell' ? s.barWeight : ex.type === 'ezbar' ? s.ezBarWeight : 0
  const weight = last ? last.weight : defaultW
  if (ex.goal.kind === 'interval') {
    const { activeSec, restSec, intervals } = ex.goal
    return {
      exerciseId,
      goalKind: 'interval',
      weight,
      targetSets: intervals,
      targetReps: 1,
      reps: Array(intervals).fill(null),
      intervalSpec: { activeSec, restSec, intervals },
    }
  }
  return {
    exerciseId,
    goalKind: 'setsreps',
    weight,
    targetSets: ex.goal.sets,
    targetReps: ex.goal.reps,
    reps: Array(ex.goal.sets).fill(null),
  }
}

// The phone's time zone right now, stamped on a session when it starts.
export function localClock(at = new Date()): { tz?: string; utcOffsetMin: number } {
  let tz: string | undefined
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {}
  // An invalid date would stamp NaN, which JSON stores as null.
  const when = Number.isFinite(at.getTime()) ? at : new Date()
  // `|| 0` turns UTC's -0 into a plain 0.
  return { ...(tz ? { tz } : {}), utcOffsetMin: -when.getTimezoneOffset() || 0 }
}

// ---------- set timing ----------
// One row of circles: the main sets of an entry, or one drop.
export interface SetRow {
  weight: number
  reps: (number | null)[]
  setTimes?: (number | null)[]
}

// The stored times as a clean array. Anything that is not a real epoch number
// (a hand-edited backup, an older build) reads as "no time" rather than breaking.
const timesOf = (row: SetRow): (number | null)[] =>
  Array.isArray(row.setTimes) ? row.setTimes.map(t => (typeof t === 'number' && Number.isFinite(t) ? t : null)) : []

function withTimes<T extends SetRow>(row: T, reps: (number | null)[], times: (number | null)[]): T {
  const { setTimes: _old, ...rest } = row
  const kept = times.slice(0, reps.length)
  while (kept.length < reps.length) kept.push(null)
  // A slot with no reps never keeps a time.
  const clean = kept.map((t, i) => (reps[i] === null || reps[i] === undefined ? null : t))
  return (clean.some(t => t !== null) ? { ...rest, reps, setTimes: clean } : { ...rest, reps }) as T
}

// Sets circle `i` of a row to `next` reps and keeps its timestamp in step.
// `at` is the moment the set was done (epoch ms), or null when the change is
// not happening live (editing a finished workout): then nothing is stamped.
//   empty -> logged     stamps `at`
//   logged -> logged    a correction: keeps the time the set was first logged
//   logged -> empty     clears the time
export function logRep<T extends SetRow>(row: T, i: number, next: number | null, at: number | null): T {
  if (i < 0 || i >= row.reps.length) return row
  const was = row.reps[i]
  const reps = row.reps.map((r, j) => (j === i ? next : r))
  const times = timesOf(row)
  while (times.length < reps.length) times.push(null)
  if (next === null) times[i] = null
  // A circle with reps but no time yet (logged before timing existed, or while
  // editing a finished workout) stays untimed on a correction: stamping it now
  // would claim the set happened now.
  else if (was === null || was === undefined) times[i] = typeof at === 'number' && Number.isFinite(at) ? at : null
  return withTimes(row, reps, times)
}

// One more empty circle at the end of a row.
export function addSetTo<T extends SetRow>(row: T): T {
  return withTimes(row, [...row.reps, null], timesOf(row))
}

// Takes the last circle off a row (callers only do this to an empty one).
export function removeLastSetFrom<T extends SetRow>(row: T): T {
  return withTimes(row, row.reps.slice(0, -1), timesOf(row))
}

// ---------- names ----------
// "Chest - Shoulders - Triceps": the muscle groups a session worked, in the
// order they first came up. Groups with something logged win; before anything
// is logged it reads off the exercises added so far. '' when there are none.
export function autoWorkoutName(data: AppData, s: Session): string {
  const groupsOf = (entries: SessionEntry[]) => {
    const out: MuscleGroup[] = []
    for (const en of entries) {
      const g = data.exercises.find(x => x.id === en.exerciseId)?.muscleGroup
      if (g && !out.includes(g)) out.push(g)
    }
    return out
  }
  const done = groupsOf(s.entries.filter(en => segmentsOf(en).some(seg => seg.reps.some(r => r !== null && r > 0))))
  return (done.length ? done : groupsOf(s.entries)).join(' - ')
}

// What to call a session on screen: its name, or the muscles it works when the
// name was left blank.
export function sessionTitle(data: AppData, s: Session): string {
  return s.workoutName.trim() || autoWorkoutName(data, s) || 'Workout'
}

// Finish tapped: stamp the time and, if the name was left blank, name the
// session after the muscles it worked. A session that was already finished
// keeps the Finish time it has (or its lack of one, for older history), so
// finishing it again days later cannot stretch the workout to the present.
export function finishSession(data: AppData, s: Session, now = Date.now()): Session {
  if (s.finished) return { ...s, workoutName: sessionTitle(data, s) }
  return { ...s, workoutName: sessionTitle(data, s), finished: true, endedAt: now }
}

// A freeform session: no template behind it, exercises get added as you go.
// It starts unnamed; see sessionTitle and finishSession.
export function createEmptySession(): Session {
  return {
    id: uid(),
    workoutId: '',
    workoutName: '',
    date: todayStr(),
    startedAt: Date.now(),
    ...localClock(),
    finished: false,
    entries: [],
    notes: '',
  }
}

export function createSession(data: AppData, w: Workout): Session {
  return {
    id: uid(),
    workoutId: w.id,
    workoutName: w.name,
    date: todayStr(),
    startedAt: Date.now(),
    ...localClock(),
    finished: false,
    entries: w.exerciseIds.map(id => makeEntry(data, id)).filter((e): e is SessionEntry => e !== null),
    notes: '',
  }
}

// How "full" an entry was completed: 1.0 = hit the goal exactly, >1 = beyond.
export function entryRatio(e: SessionEntry): number {
  const done = e.reps.reduce<number>((a, b) => a + (b ?? 0), 0)
  const target = e.targetSets * e.targetReps
  return target > 0 ? done / target : 0
}

export function repsSummary(reps: (number | null)[]): string {
  return reps.map(r => (r === null ? '–' : String(r))).join(' · ')
}

export function ratioColor(ratio: number): string {
  const hue = 120 * Math.max(0, Math.min(1, ratio))
  return `hsl(${hue}, 75%, 50%)`
}

export function formatDate(dateStr: string): string {
  try {
    return new Date(dateStr + 'T12:00:00').toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return dateStr
  }
}

// Per-entry totals used by the volume reports. A set only counts once at least
// one rep is logged against it. Bodyweight work (weight 0) contributes sets and
// reps but no tonnage — adding reps into a pound total would be meaningless.
export interface EntryStats {
  sets: number
  reps: number
  tonnage: number
}

// `sides` is 2 for per-side work (see sidesFor): 10 reps with a 30 lb dumbbell
// in each hand moves 600 lb, not 300. Only tonnage doubles — sets and reps stay
// as logged, because "3 × 10 each arm" is three sets of ten in every program
// ever written, not six sets of twenty.
//
// Weight changes (the `drops` rows, lighter or heavier) count like any other
// set at their own weight: each circle with reps is a set, and its tonnage is
// that row's weight × its reps.
export function entryStats(e: SessionEntry, sides: 1 | 2): EntryStats {
  let sets = 0
  let reps = 0
  let tonnage = 0
  for (const seg of segmentsOf(e)) {
    let segReps = 0
    for (const r of seg.reps) {
      if (r === null || r <= 0) continue
      sets++
      segReps += r
    }
    reps += segReps
    if (seg.weight > 0) tonnage += seg.weight * segReps * sides
  }
  return { sets, reps, tonnage }
}

// The main sets followed by every weight change, each at its own weight.
export function segmentsOf(e: Pick<SessionEntry, 'weight' | 'reps' | 'drops'>): DropSet[] {
  return [{ weight: e.weight, reps: e.reps }, ...(e.drops ?? [])]
}

// "100 lb — 5 · 5 · 5 ▸ 70 lb — 8 ▸ 50 lb — 6 · 5": the main sets, then each
// drop. `w` formats a weight (it returns '' for bodyweight).
export function setsSummary(e: Pick<SessionEntry, 'weight' | 'reps' | 'drops'>, w: (weight: number) => string): string {
  return segmentsOf(e)
    .map(seg => {
      const label = w(seg.weight)
      return (label ? `${label} — ` : '') + repsSummary(seg.reps)
    })
    .join(' ▸ ')
}

// The weight a new weight change starts at: last time's weight at the same
// position if there was one (up or down: you probably load the same again),
// otherwise the weight it follows, ready to be nudged either way.
export function defaultChangeWeight(from: number, lastTime?: number): number {
  return lastTime !== undefined && Number.isFinite(lastTime) && lastTime >= 0 ? lastTime : from
}

// Which way a weight change went, compared with the row right before it. A
// lighter row is a drop set; a heavier or equal one is just more sets (an
// added-weight or split set). The levels make the same call (levels.ts).
export type WeightDir = 'up' | 'down' | 'same'
export function weightDir(prev: number, w: number): WeightDir {
  return w > prev ? 'up' : w < prev ? 'down' : 'same'
}

// "↑ +20", "↓ −45", "= same": a weight change as its card heads it.
export function weightChangeLabel(prev: number, w: number): string {
  const d = Math.round((w - prev) * 100) / 100
  return d > 0 ? `↑ +${d}` : d < 0 ? `↓ −${-d}` : '= same'
}

// The exercise picker, split by muscle group. Groups already in this workout
// come first, the most recently added one at the top, so after Overhead Press
// the next pick starts at Shoulders. Every other group follows in the usual
// order. Exercises already in the workout are left out.
export interface PickerGroup {
  group: MuscleGroup
  inSession: boolean
  exercises: Exercise[]
}

export function pickerGroups(data: AppData, session: Session, search: string): PickerGroup[] {
  const q = search.trim().toLowerCase()
  const used = new Set(session.entries.map(en => en.exerciseId))
  const available = data.exercises.filter(e => !used.has(e.id) && e.name.toLowerCase().includes(q))

  const sessionGroups: MuscleGroup[] = []
  for (let i = session.entries.length - 1; i >= 0; i--) {
    const g = data.exercises.find(x => x.id === session.entries[i].exerciseId)?.muscleGroup
    if (g && !sessionGroups.includes(g)) sessionGroups.push(g)
  }
  const order: MuscleGroup[] = [...sessionGroups]
  for (const g of [...MUSCLE_GROUPS, ...available.map(e => e.muscleGroup)]) {
    if (!order.includes(g)) order.push(g)
  }

  return order
    .map(group => ({
      group,
      inSession: sessionGroups.includes(group),
      exercises: pinnedFirst(available.filter(e => e.muscleGroup === group)),
    }))
    .filter(g => g.exercises.length > 0)
}

// Sides are read from the exercise library rather than snapshotted onto the
// entry, so correcting an exercise fixes the volume of every session that used
// it — including the ones logged before it was marked per-side.
export function sidesForEntry(data: AppData, e: SessionEntry): 1 | 2 {
  return sidesFor(data.exercises.find(x => x.id === e.exerciseId))
}

// Sessions are bucketed by the day they were logged for, not the exact clock
// time they were started, so a late-night workout lands on the right day.
export function sessionTime(s: Session): number {
  const t = Date.parse(s.date + 'T12:00:00')
  return Number.isNaN(t) ? s.startedAt : t
}
