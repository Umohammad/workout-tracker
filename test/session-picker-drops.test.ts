import { describe, expect, it } from 'vitest'
import { buildReport, entryStats as apiEntryStats } from '../api/_lib/report.js'
import { renderMarkdown } from '../api/_lib/markdown.js'
import { isAppData } from '../api/_lib/validate.js'
import { defaultChangeWeight, entryStats, pickerGroups, setsSummary, weightChangeLabel, weightDir } from '../src/sessions'
import { inWorkout, leavesWorkout, type View } from '../src/nav'
import { AppData, Exercise, MuscleGroup, Session, SessionEntry } from '../src/types'
import { defaultSettings } from '../src/seed'

const ex = (id: string, muscleGroup: MuscleGroup, extra: Partial<Exercise> = {}): Exercise => ({
  id,
  name: id,
  type: 'barbell',
  muscleGroup,
  goal: { kind: 'setsreps', sets: 3, reps: 8 },
  ...extra,
})

const entry = (exerciseId: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  exerciseId,
  goalKind: 'setsreps',
  weight: 100,
  targetSets: 3,
  targetReps: 8,
  reps: [null, null, null],
  ...extra,
})

const session = (entries: SessionEntry[], extra: Partial<Session> = {}): Session => ({
  id: 's',
  workoutId: '',
  workoutName: 'Freeform Workout',
  date: '2026-12-01',
  startedAt: Date.parse('2026-12-01T17:00:00Z'),
  finished: false,
  entries,
  notes: '',
  ...extra,
})

const data = (sessions: Session[]): AppData => ({
  exercises: [
    ex('Bench', 'Chest'),
    ex('Fly', 'Chest'),
    ex('OHP', 'Shoulders'),
    ex('Lateral raise', 'Shoulders', { pinned: true }),
    ex('Squat', 'Legs'),
    ex('Curl', 'Biceps'),
  ],
  workouts: [],
  sessions,
  settings: defaultSettings(),
})

describe('pickerGroups', () => {
  it('groups by muscle in the usual order when the workout is empty', () => {
    const s = session([])
    const g = pickerGroups(data([s]), s, '')
    expect(g.map(x => x.group)).toEqual(['Chest', 'Shoulders', 'Biceps', 'Legs'])
    expect(g.every(x => !x.inSession)).toBe(true)
  })

  it('moves a group already in the workout to the top and leaves out exercises already added', () => {
    const s = session([entry('OHP')])
    const g = pickerGroups(data([s]), s, '')
    expect(g[0]).toMatchObject({ group: 'Shoulders', inSession: true })
    expect(g[0].exercises.map(e => e.id)).toEqual(['Lateral raise'])
    expect(g.slice(1).map(x => x.group)).toEqual(['Chest', 'Biceps', 'Legs'])
  })

  it('puts the most recently added group first', () => {
    const s = session([entry('OHP'), entry('Squat')])
    const g = pickerGroups(data([s]), s, '')
    expect(g.map(x => [x.group, x.inSession])).toEqual([
      ['Shoulders', true],
      ['Chest', false],
      ['Biceps', false],
    ])
    // Legs has nothing left to add, so it drops out; with another leg exercise it would lead.
    const s2 = session([entry('OHP'), entry('Bench')])
    expect(pickerGroups(data([s2]), s2, '').map(x => x.group)).toEqual(['Chest', 'Shoulders', 'Biceps', 'Legs'])
  })

  it('filters by search and hides empty groups', () => {
    const s = session([])
    const g = pickerGroups(data([s]), s, 'cU')
    expect(g.map(x => [x.group, x.exercises.map(e => e.id)])).toEqual([['Biceps', ['Curl']]])
  })

  it('keeps pinned exercises first inside a group', () => {
    const s = session([])
    const shoulders = pickerGroups(data([s]), s, '').find(x => x.group === 'Shoulders')!
    expect(shoulders.exercises.map(e => e.id)).toEqual(['Lateral raise', 'OHP'])
  })
})

describe('drop sets', () => {
  const withDrops = entry('Bench', {
    weight: 100,
    reps: [8, 8, null],
    drops: [
      { weight: 70, reps: [6, 5] },
      { weight: 50, reps: [4, null] },
    ],
  })

  it('count toward sets, reps and tonnage at their own weight', () => {
    expect(entryStats(withDrops, 1)).toEqual({ sets: 5, reps: 31, tonnage: 100 * 16 + 70 * 11 + 50 * 4 })
    expect(entryStats(withDrops, 2).tonnage).toBe(2 * (100 * 16 + 70 * 11 + 50 * 4))
  })

  it('server stats match the app', () => {
    for (const sides of [1, 2] as const) {
      const a = entryStats(withDrops, sides)
      const b = apiEntryStats(withDrops, sides)
      expect({ sets: b.sets, reps: b.reps, tonnage: b.volume }).toEqual(a)
    }
  })

  it('entries without drops are unchanged', () => {
    expect(entryStats(entry('Bench', { reps: [8, 7, null] }), 1)).toEqual({ sets: 2, reps: 15, tonnage: 1500 })
  })

  it('summarise main sets then each drop', () => {
    expect(setsSummary(withDrops, w => `${w} lb`)).toBe('100 lb — 8 · 8 · – ▸ 70 lb — 6 · 5 ▸ 50 lb — 4 · –')
  })

  it('a new weight change starts at last time\'s weight there, else where it left off', () => {
    expect(defaultChangeWeight(100)).toBe(100)
    expect(defaultChangeWeight(100, 120)).toBe(120)
    expect(defaultChangeWeight(100, 60)).toBe(60)
    expect(defaultChangeWeight(45, 0)).toBe(0)
  })

  it('reads a weight change as up, down or the same', () => {
    expect(weightDir(100, 120)).toBe('up')
    expect(weightDir(100, 70)).toBe('down')
    expect(weightDir(100, 100)).toBe('same')
    expect(weightChangeLabel(100, 120)).toBe('↑ +20')
    expect(weightChangeLabel(100, 77.5)).toBe('↓ −22.5')
    expect(weightChangeLabel(100, 100)).toBe('= same')
  })

  it('are validated on sync and shown in the AI report', () => {
    const d = data([session([withDrops], { finished: true })])
    expect(isAppData(d)).toBe(true)
    expect(isAppData({ ...d, sessions: [session([{ ...withDrops, drops: [{ weight: '70', reps: [] }] as any }])] })).toBe(false)

    const r = buildReport(d, {
      now: new Date('2026-12-02T15:00:00Z'),
      syncedAt: null,
      baseUrl: 'https://w.test',
      weeks: 4,
      sessions: 10,
    })
    expect(r.recentSessions[0].exercises[0]).toMatchObject({ drops: withDrops.drops })
    expect(r.recentSessions[0].totals.volume).toBe(100 * 16 + 70 * 11 + 50 * 4)
    const md = renderMarkdown(r)
    expect(md).toContain('8, 8, – ▸ 70 lb: 6, 5 ▸ 50 lb: 4, –')
  })
})

describe('leaving a workout', () => {
  const session: View = { name: 'session', sessionId: 's1' }
  const newEx: View = { name: 'editExercise', exerciseId: null, back: session, addToSessionId: 's1' }
  it('counts the workout and an exercise created from its picker as inside it', () => {
    expect(inWorkout(session)).toBe(true)
    expect(inWorkout(newEx)).toBe(true)
    expect(inWorkout({ name: 'editExercise', exerciseId: 'x', back: { name: 'exercises' } })).toBe(false)
  })
  it('stops on every way out, and not when creating an exercise for the workout', () => {
    for (const to of [{ name: 'home' }, { name: 'history' }, { name: 'progress' }, { name: 'settings' }, { name: 'exercises' }] as View[]) {
      expect(leavesWorkout(session, to)).toBe(true)
      expect(leavesWorkout(newEx, to)).toBe(true)
    }
    expect(leavesWorkout(session, newEx)).toBe(false)
    expect(leavesWorkout(newEx, session)).toBe(false)
    expect(leavesWorkout({ name: 'home' }, session)).toBe(false)
  })
})
