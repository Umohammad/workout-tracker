import { isPerSide } from './types'
import type { AppData, Exercise, Session, SessionEntry } from './types'

// Merging one exercise into another: for two library entries that turned out to
// be the same movement. Every logged set of `from` becomes a set of `into`,
// saved workouts that listed `from` list `into` instead, and `from` leaves the
// library. Nothing logged is dropped: this only changes which exercise the sets
// belong to.
//
// A coach plan that was queued before the merge still names `from` by id. It
// lives in the coach queue, not in AppData, so it is out of reach here; starting
// such a plan rebuilds `from` from the plan's own copy (see sessionFromPlan).

export interface MergeSummary {
  // Sessions with at least one logged set of `from`.
  sessions: number
  // Logged sets of `from`, drop sets included.
  sets: number
  // Saved workouts that list `from`.
  workouts: number
  // The two count volume differently (one is per side, the other is total), so
  // the moved history will be counted the way `into` counts.
  sidesDiffer: boolean
}

const loggedIn = (reps: (number | null)[]) => reps.filter(r => r !== null).length
const loggedSets = (e: SessionEntry) => loggedIn(e.reps) + (e.drops ?? []).reduce((n, d) => n + loggedIn(d.reps), 0)

// Exercises `from` can be merged into: any other one logged the same way (reps
// with reps, timed rounds with timed rounds), same muscle group first.
export function mergeTargets(data: AppData, fromId: string): Exercise[] {
  const from = data.exercises.find(e => e.id === fromId)
  if (!from) return []
  return data.exercises
    .filter(e => e.id !== fromId && e.goal.kind === from.goal.kind)
    .sort((a, b) => Number(b.muscleGroup === from.muscleGroup) - Number(a.muscleGroup === from.muscleGroup) || a.name.localeCompare(b.name))
}

export function mergeSummary(data: AppData, fromId: string, intoId: string): MergeSummary {
  const from = data.exercises.find(e => e.id === fromId)
  const into = data.exercises.find(e => e.id === intoId)
  let sessions = 0
  let sets = 0
  for (const s of data.sessions) {
    const n = s.entries.filter(e => e.exerciseId === fromId).reduce((sum, e) => sum + loggedSets(e), 0)
    if (n > 0) sessions++
    sets += n
  }
  return {
    sessions,
    sets,
    workouts: data.workouts.filter(w => w.exerciseIds.includes(fromId)).length,
    sidesDiffer: !!from && !!into && isPerSide(from) !== isPerSide(into),
  }
}

const sameSpec = (a: SessionEntry, b: SessionEntry) =>
  a.intervalSpec?.activeSec === b.intervalSpec?.activeSec &&
  a.intervalSpec?.restSec === b.intervalSpec?.restSec

// Two entries can become one row of circles only when a circle means the same
// thing in both: same kind of goal, same weight, same interval timing.
const foldable = (a: SessionEntry, b: SessionEntry) => a.goalKind === b.goalKind && a.weight === b.weight && sameSpec(a, b)

// `b` was logged after `a` in the same workout: a's logged sets, then b's, then
// empty circles up to a's target. Set times travel with their sets.
function fold(a: SessionEntry, b: SessionEntry): SessionEntry {
  const reps: (number | null)[] = []
  const times: (number | null)[] = []
  for (const e of [a, b]) {
    e.reps.forEach((r, i) => {
      if (r === null) return
      reps.push(r)
      times.push(e.setTimes?.[i] ?? null)
    })
  }
  while (reps.length < a.targetSets) {
    reps.push(null)
    times.push(null)
  }
  const drops = [...(a.drops ?? []), ...(b.drops ?? [])]
  const note = [a.coachNote, b.coachNote].filter(Boolean).join(' · ')
  const { setTimes: _t, drops: _d, coachNote: _n, ...rest } = a
  return {
    ...rest,
    reps,
    ...(times.some(t => t !== null) ? { setTimes: times } : {}),
    ...(drops.length ? { drops } : {}),
    ...(note ? { coachNote: note } : {}),
  }
}

function mergeInSession(s: Session, fromId: string, intoId: string): Session {
  if (!s.entries.some(e => e.exerciseId === fromId)) return s
  const entries: SessionEntry[] = []
  // Parallel to `entries`: whether that entry holds sets that came from `from`.
  const moved: boolean[] = []
  for (const e of s.entries) {
    const isFrom = e.exerciseId === fromId
    const next = isFrom ? { ...e, exerciseId: intoId } : e
    // A workout that logged both exercises ends up with one entry where the two
    // line up, so charts and "last time" (which read one entry per workout) see
    // all of it. Where they do not line up, both entries are kept as they are.
    // Two entries that were both `into` already are never touched.
    const at =
      next.exerciseId === intoId
        ? entries.findIndex((x, i) => x.exerciseId === intoId && (isFrom || moved[i]) && foldable(x, next))
        : -1
    if (at >= 0) {
      entries[at] = fold(entries[at], next)
      moved[at] = true
    } else {
      entries.push(next)
      moved.push(isFrom)
    }
  }
  return { ...s, entries }
}

// Returns the data unchanged when the merge makes no sense (unknown ids, the
// same exercise twice, or reps merged with timed rounds).
export function mergeExercise(data: AppData, fromId: string, intoId: string): AppData {
  const from = data.exercises.find(e => e.id === fromId)
  const into = data.exercises.find(e => e.id === intoId)
  if (!from || !into || fromId === intoId || from.goal.kind !== into.goal.kind) return data
  return {
    ...data,
    exercises: data.exercises
      .filter(e => e.id !== fromId)
      .map(e => (e.id === intoId && from.pinned && !e.pinned ? { ...e, pinned: true } : e)),
    workouts: data.workouts.map(w => {
      if (!w.exerciseIds.includes(fromId)) return w
      const ids = w.exerciseIds.map(id => (id === fromId ? intoId : id))
      return { ...w, exerciseIds: ids.filter((id, i) => ids.indexOf(id) === i) }
    }),
    sessions: data.sessions.map(s => mergeInSession(s, fromId, intoId)),
  }
}
