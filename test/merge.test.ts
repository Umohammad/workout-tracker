import { describe, expect, it } from 'vitest'
import { mergeExercise, mergeSummary, mergeTargets } from '../src/merge'
import { defaultSettings } from '../src/seed'
import type { AppData, Exercise, Session, SessionEntry } from '../src/types'

const ex = (id: string, over: Partial<Exercise> = {}): Exercise => ({
  id, name: id, type: 'cable', muscleGroup: 'Triceps', goal: { kind: 'setsreps', sets: 3, reps: 12 }, ...over,
})
const entry = (exerciseId: string, reps: (number | null)[], over: Partial<SessionEntry> = {}): SessionEntry => ({
  exerciseId, goalKind: 'setsreps', weight: 70, targetSets: 3, targetReps: 12, reps, ...over,
})
const session = (id: string, entries: SessionEntry[], over: Partial<Session> = {}): Session => ({
  id, workoutId: '', workoutName: 'W', date: '2026-10-05', startedAt: 1, finished: true, notes: '', entries, ...over,
})
const base = (sessions: Session[], over: Partial<AppData> = {}): AppData => ({
  exercises: [ex('short'), ex('main'), ex('curl', { muscleGroup: 'Biceps' }), ex('plank', { goal: { kind: 'interval', activeSec: 60, restSec: 60, intervals: 3 } })],
  workouts: [],
  sessions,
  settings: defaultSettings(),
  ...over,
})
const logged = (d: AppData, id: string) =>
  d.sessions.flatMap(s => s.entries.filter(e => e.exerciseId === id)).reduce((n, e) => n + e.reps.filter(r => r !== null).length + (e.drops ?? []).reduce((m, x) => m + x.reps.filter(r => r !== null).length, 0), 0)

describe('mergeExercise', () => {
  it('moves every logged set to the other exercise and removes the first from the library', () => {
    const d = base([session('a', [entry('short', [12, 11, 10])]), session('b', [entry('main', [12, 12, 12])]), session('c', [entry('curl', [8])])])
    const out = mergeExercise(d, 'short', 'main')
    expect(out.exercises.map(e => e.id)).toEqual(['main', 'curl', 'plank'])
    expect(out.sessions.flatMap(s => s.entries).some(e => e.exerciseId === 'short')).toBe(false)
    expect(logged(out, 'main')).toBe(6)
    expect(out.sessions[2]).toBe(d.sessions[2])
    expect(out.sessions[0].entries[0]).toEqual({ ...d.sessions[0].entries[0], exerciseId: 'main' })
  })

  it('makes one entry of a workout that logged both at the same weight, keeping set times and drops', () => {
    const d = base([
      session('a', [
        entry('main', [12, 10, null], { setTimes: [100, 200, null], drops: [{ weight: 50, reps: [8] }] }),
        entry('curl', [8]),
        entry('short', [11, 9, 8], { setTimes: [300, 400, 500], coachNote: 'elbows in' }),
      ]),
    ])
    const out = mergeExercise(d, 'short', 'main')
    expect(out.sessions[0].entries).toHaveLength(2)
    const m = out.sessions[0].entries[0]
    expect(m.exerciseId).toBe('main')
    expect(m.reps).toEqual([12, 10, 11, 9, 8])
    expect(m.setTimes).toEqual([100, 200, 300, 400, 500])
    expect(m.drops).toEqual([{ weight: 50, reps: [8] }])
    expect(m.coachNote).toBe('elbows in')
    expect(logged(out, 'main')).toBe(logged(d, 'main') + logged(d, 'short'))
  })

  it('puts the sets in workout order when the merged exercise came first, and pads to the target', () => {
    const d = base([session('a', [entry('short', [11, null, null]), entry('main', [12, null, null])])])
    const m = mergeExercise(d, 'short', 'main').sessions[0].entries
    expect(m).toHaveLength(1)
    expect(m[0].reps).toEqual([11, 12, null])
    expect(m[0].setTimes).toBeUndefined()
  })

  it('keeps two entries when the weights differ', () => {
    const d = base([session('a', [entry('main', [12, 12, 12]), entry('short', [10, 10, 10], { weight: 40 })])])
    const m = mergeExercise(d, 'short', 'main').sessions[0].entries
    expect(m.map(e => [e.exerciseId, e.weight, e.reps])).toEqual([['main', 70, [12, 12, 12]], ['main', 40, [10, 10, 10]]])
  })

  it('leaves two entries that were already the target alone', () => {
    const d = base([session('a', [entry('main', [12]), entry('main', [11]), entry('short', [10], { weight: 40 })])])
    const m = mergeExercise(d, 'short', 'main').sessions[0].entries
    expect(m.map(e => e.reps)).toEqual([[12], [11], [10]])
  })

  it('points saved workouts at the target without listing it twice, and carries a pin over', () => {
    const d = base([], {
      exercises: [ex('short', { pinned: true }), ex('main')],
      workouts: [
        { id: 'w1', name: 'Push', exerciseIds: ['curl', 'short'] },
        { id: 'w2', name: 'Arms', exerciseIds: ['short', 'curl', 'main'] },
        { id: 'w3', name: 'Other', exerciseIds: ['curl'] },
      ],
    })
    const out = mergeExercise(d, 'short', 'main')
    expect(out.workouts.map(w => w.exerciseIds)).toEqual([['curl', 'main'], ['main', 'curl'], ['curl']])
    expect(out.workouts[2]).toBe(d.workouts[2])
    expect(out.exercises).toEqual([ex('main', { pinned: true })])
  })

  it('refuses a merge that makes no sense', () => {
    const d = base([session('a', [entry('short', [12])])])
    expect(mergeExercise(d, 'short', 'short')).toBe(d)
    expect(mergeExercise(d, 'short', 'gone')).toBe(d)
    expect(mergeExercise(d, 'gone', 'main')).toBe(d)
    expect(mergeExercise(d, 'short', 'plank')).toBe(d)
  })
})

describe('mergeTargets and mergeSummary', () => {
  it('offers exercises logged the same way, same muscle group first', () => {
    const d = base([])
    expect(mergeTargets(d, 'short').map(e => e.id)).toEqual(['main', 'curl'])
    expect(mergeTargets(d, 'plank')).toEqual([])
  })

  it('counts what would move and flags a per-side mismatch', () => {
    const d = base(
      [session('a', [entry('short', [12, 11, null], { drops: [{ weight: 50, reps: [8, null] }] })]), session('b', [entry('short', [null, null, null])])],
      { workouts: [{ id: 'w', name: 'Push', exerciseIds: ['short'] }] },
    )
    expect(mergeSummary(d, 'short', 'main')).toEqual({ sessions: 1, sets: 3, workouts: 1, sidesDiffer: false })
    const d2 = { ...d, exercises: [ex('short', { perSide: true }), ex('main')] }
    expect(mergeSummary(d2, 'short', 'main').sidesDiffer).toBe(true)
  })
})
