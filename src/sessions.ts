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

// A freeform session: no template behind it, exercises get added as you go.
export function createEmptySession(): Session {
  return {
    id: uid(),
    workoutId: '',
    workoutName: 'Freeform Workout',
    date: todayStr(),
    startedAt: Date.now(),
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
// Drop sets count like any other set at their own (lighter) weight: each drop
// circle with reps is a set, and its tonnage is the drop weight × its reps.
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

// The main sets followed by every drop, each at its own weight.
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

// The weight a new drop starts at. Last time's drop at the same position wins
// (you probably strip to the same plates again); otherwise about a quarter off
// the weight it drops from, snapped to the step grid and never below the bar.
export function defaultDropWeight(from: number, step: number, min: number, lastTime?: number): number {
  if (lastTime !== undefined && lastTime < from) return lastTime
  if (from <= min) return min
  const raw = min + Math.round((from * 0.75 - min) / step) * step
  let w = Math.round(raw * 100) / 100
  if (w >= from) w = from - step
  return Math.max(min, Math.round(w * 100) / 100)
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
