import { describe, expect, it } from 'vitest'
import { MAX_TIMELINE_SESSIONS, isoWithOffset, workoutTimeline } from '../api/_lib/timeline'
import { demoData } from '../src/seed'
import type { AppData, Exercise, Session, SessionEntry } from '../src/types'

const MIN = 60_000
const HOUR = 60 * MIN
// 2026-12-09 18:00 in Chicago (UTC-6) is 2026-12-10 00:00 UTC.
const T0 = Date.UTC(2026, 11, 10, 0, 0, 0)
const NOW = new Date(T0 + 4 * HOUR)

const ex = (id: string, name: string, muscleGroup: Exercise['muscleGroup'], interval = false): Exercise => ({
  id,
  name,
  type: 'barbell',
  muscleGroup,
  goal: interval ? { kind: 'interval', activeSec: 30, restSec: 15, intervals: 3 } : { kind: 'setsreps', sets: 3, reps: 5 },
})

const EXERCISES = [ex('sq', 'Back Squat', 'Legs'), ex('bp', 'Bench Press', 'Chest'), ex('row', 'Rower', 'Full Body', true)]

const entry = (exerciseId: string, reps: (number | null)[], setTimes?: (number | null)[], extra: Partial<SessionEntry> = {}): SessionEntry => ({
  exerciseId,
  goalKind: 'setsreps',
  weight: 100,
  targetSets: reps.length,
  targetReps: 5,
  reps,
  ...(setTimes ? { setTimes } : {}),
  ...extra,
})

const session = (over: Partial<Session> = {}): Session => ({
  id: 's1',
  workoutId: '',
  workoutName: 'Legs Day',
  date: '2026-12-09',
  startedAt: T0,
  tz: 'America/Chicago',
  utcOffsetMin: -360,
  finished: true,
  entries: [],
  notes: '',
  ...over,
})

const data = (sessions: Session[]): AppData => ({
  exercises: EXERCISES,
  workouts: [],
  sessions,
  settings: { barWeight: 45, ezBarWeight: 25, plates: [], weightStep: 5, defaultTimerSec: 90, unit: 'lb' },
})

const run = (sessions: Session[], opts: Record<string, unknown> = {}) =>
  workoutTimeline(data(sessions), { now: NOW, ...opts }) as any

const only = (sessions: Session[], opts: Record<string, unknown> = {}) => run(sessions, opts).sessions[0]

describe('isoWithOffset', () => {
  it('formats negative, positive, half-hour and zero offsets', () => {
    expect(isoWithOffset(Date.UTC(2026, 11, 10, 0, 4, 11), -360)).toBe('2026-12-09T18:04:11-06:00')
    expect(isoWithOffset(Date.UTC(2026, 11, 10, 0, 4, 11), 60)).toBe('2026-12-10T01:04:11+01:00')
    expect(isoWithOffset(Date.UTC(2026, 11, 10, 0, 4, 11), 330)).toBe('2026-12-10T05:34:11+05:30')
    expect(isoWithOffset(Date.UTC(2026, 11, 10, 0, 4, 11), -210)).toBe('2026-12-09T20:34:11-03:30')
    expect(isoWithOffset(Date.UTC(2026, 11, 10, 0, 4, 11), 345)).toBe('2026-12-10T05:49:11+05:45')
    expect(isoWithOffset(Date.UTC(2026, 11, 10, 0, 4, 11), 0)).toBe('2026-12-10T00:04:11+00:00')
  })
})

describe('workoutTimeline', () => {
  it('lists timed sets in order with one bout from Start to Finish', () => {
    const s = only([
      session({
        endedAt: T0 + 30 * MIN,
        entries: [
          entry('sq', [5, 5, null], [T0 + 5 * MIN, T0 + 9 * MIN, null]),
          entry('bp', [8], [T0 + 20 * MIN], { drops: [{ weight: 70, reps: [6], setTimes: [T0 + 21 * MIN] }] }),
        ],
      }),
    ])
    expect(s.clock).toBe('timed')
    expect(s.status).toBe('finished')
    expect(s.tzSource).toBe('recorded')
    expect(s.startedAtLocal).toBe('2026-12-09T18:00:00-06:00')
    expect(s.exercises).toEqual([{ name: 'Back Squat', muscle: 'Legs' }, { name: 'Bench Press', muscle: 'Chest' }])
    expect(s.sets.map((x: any) => [x.ex, x.kind, x.n, x.weight, x.reps])).toEqual([
      [0, 'set', 1, 100, 5],
      [0, 'set', 2, 100, 5],
      [1, 'set', 1, 100, 8],
      [1, 'drop', 1, 70, 6],
    ])
    expect(s.sets[3].drop).toBe(1)
    expect(s.sets[0].local).toBe('2026-12-09T18:05:00-06:00')
    expect(s.bouts).toEqual([
      expect.objectContaining({ start: T0, startFrom: 'start tap', end: T0 + 30 * MIN, endFrom: 'finish tap', minutes: 30, sets: 4 }),
    ])
    expect(s.flags).toBeUndefined()
    expect(s.untimedSets).toBe(0)
  })

  it('ends at the last set when Finish was tapped late or never', () => {
    const late = only([session({ endedAt: T0 + 3 * HOUR, entries: [entry('sq', [5], [T0 + 10 * MIN])] })])
    expect(late.bouts[0]).toMatchObject({ end: T0 + 10 * MIN, endFrom: 'last set' })
    expect(late.flags).toContain('finish_late')

    const never = only([session({ finished: false, entries: [entry('sq', [5], [T0 + 10 * MIN])] })], { now: new Date(T0 + HOUR) })
    expect(never.status).toBe('in progress')
    expect(never.bouts[0]).toMatchObject({ end: T0 + 10 * MIN, endFrom: 'last set' })
    expect(never.stale).toBeUndefined()

    const before = only([session({ endedAt: T0 + 5 * MIN, entries: [entry('sq', [5], [T0 + 10 * MIN])] })])
    expect(before.bouts[0].endFrom).toBe('last set')
    expect(before.flags).toContain('finish_ignored')
  })

  it('splits a session resumed the next day into bouts instead of one 20-hour workout', () => {
    // `now` has to be after the resumed set, or it would be scrubbed as a future time.
    const r = workoutTimeline(
      data([session({ endedAt: T0 + 20 * HOUR + 5 * MIN, entries: [entry('sq', [5, 5, 5], [T0 + 5 * MIN, T0 + 10 * MIN, T0 + 20 * HOUR])] })]),
      { now: new Date(T0 + 21 * HOUR) }
    ) as any
    const t = r.sessions[0]
    expect(t.bouts).toHaveLength(2)
    expect(t.bouts[0]).toMatchObject({ start: T0, end: T0 + 10 * MIN, sets: 2, endFrom: 'last set' })
    expect(t.bouts[1]).toMatchObject({ start: T0 + 20 * HOUR, startFrom: 'first set', end: T0 + 20 * HOUR + 5 * MIN, endFrom: 'finish tap', sets: 1 })
    expect(t.sets.map((x: any) => x.bout)).toEqual([0, 0, 1])
    expect(t.activeMinutes).toBe(15)
    expect(t.flags).toContain('resumed')
  })

  it('estimates the start when Start was tapped long before the first set', () => {
    const s = only([session({ entries: [entry('sq', [5], [T0 + 2 * HOUR])], endedAt: T0 + 2 * HOUR + MIN })])
    expect(s.bouts[0]).toMatchObject({ start: T0 + 2 * HOUR, startFrom: 'first set' })
    expect(s.flags).toContain('start_estimated')
  })

  it('flags sets of one exercise logged within seconds as batch-logged', () => {
    const s = only([
      session({
        entries: [
          entry('sq', [5, 5, 5], [T0 + 10 * MIN, T0 + 10 * MIN + 3000, T0 + 10 * MIN + 6000]),
          entry('bp', [5, 5], [T0 + 10 * MIN + 1000, T0 + 15 * MIN]),
        ],
      }),
    ])
    const batch = s.sets.filter((x: any) => x.batch).map((x: any) => [x.ex, x.n])
    expect(batch).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
    ])
    expect(s.flags).toContain('batch_logged')
  })

  it('scrubs times from a clock that moved backwards or into the future', () => {
    const s = only([
      session({
        entries: [entry('sq', [5, 5, 5, 5, 5], [T0 - HOUR, T0 + 10 * MIN, NOW.getTime() + HOUR, Number.NaN as unknown as number, 'x' as unknown as number])],
      }),
    ])
    expect(s.timedSets).toBe(1)
    expect(s.untimedSets).toBe(4)
    expect(s.flags).toContain('times_scrubbed')
    // A couple of minutes of skew is tolerated.
    const skew = only([session({ entries: [entry('sq', [5], [T0 - 2 * MIN])] })])
    expect(skew.timedSets).toBe(1)
    expect(skew.bouts[0]).toMatchObject({ start: T0 - 2 * MIN, startFrom: 'first set' })
  })

  it('marks an unfinished session stale after 3 quiet hours and never extends it to now', () => {
    const s = workoutTimeline(data([session({ finished: false, entries: [entry('sq', [5], [T0 + 5 * MIN])] })]), {
      now: new Date(T0 + 10 * HOUR),
    }) as any
    const t = s.sessions[0]
    expect(t.stale).toBe(true)
    expect(t.flags).toContain('stale')
    expect(t.bouts[0].end).toBe(T0 + 5 * MIN)
  })

  it('reports legacy sessions as start-only with no invented duration', () => {
    const s = only([session({ tz: undefined, utcOffsetMin: undefined, endedAt: undefined, entries: [entry('sq', [5, 5])] })])
    expect(s.clock).toBe('start only')
    expect(s.untimedSets).toBe(2)
    expect(s.bouts).toBeUndefined()
    expect(s.activeMinutes).toBeUndefined()
    expect(s.startedAt).toBe(T0)
    expect(s.tzSource).toBe('assumed UTC')
    expect(s.startedAtLocal).toBe('2026-12-10T00:00:00+00:00')

    const bad = only([session({ startedAt: Date.UTC(2020, 0, 1), entries: [entry('sq', [5])] })])
    expect(bad.clock).toBe('none')
    expect(bad.startedAt).toBeNull()
    expect(bad.startedAtLocal).toBeUndefined()
  })

  it('treats seeded demo data as start-only history', () => {
    const r = workoutTimeline(demoData(), { now: new Date(), sessions: 3 }) as any
    expect(r.sessions.length).toBeGreaterThan(0)
    for (const s of r.sessions) {
      expect(s.clock).toBe('start only')
      expect(s.bouts).toBeUndefined()
    }
  })

  it('assumes the time zone of the nearest session that recorded one', () => {
    const r = run([
      session({ id: 'old', date: '2026-11-01', startedAt: Date.UTC(2026, 10, 1, 23), tz: undefined, utcOffsetMin: undefined, entries: [entry('sq', [5])] }),
      session({ id: 'near', date: '2026-11-03', startedAt: Date.UTC(2026, 10, 3, 23), tz: 'Asia/Kolkata', utcOffsetMin: 330, entries: [entry('sq', [5])] }),
      session({ id: 'far', date: '2026-12-09', startedAt: T0, tz: 'America/Chicago', utcOffsetMin: -360, entries: [entry('sq', [5])] }),
    ])
    const old = r.sessions.find((s: any) => s.id === 'old')
    expect(old).toMatchObject({ tz: 'Asia/Kolkata', utcOffsetMin: 330, tzSource: 'assumed' })
    expect(old.startedAtLocal).toMatch(/\+05:30$/)
  })

  it('names blank sessions after the muscles worked, else "Workout"', () => {
    expect(only([session({ workoutName: '  ', entries: [entry('bp', [5]), entry('sq', [5]), entry('row', [null])] })]).name).toBe('Chest - Legs')
    expect(only([session({ workoutName: '', entries: [entry('gone', [5])] })]).name).toBe('Workout')
  })

  it('reports interval rounds with their work seconds', () => {
    const s = only([
      session({
        entries: [
          entry('row', [1, 1, null], [T0 + 5 * MIN, T0 + 6 * MIN, null], {
            goalKind: 'interval',
            intervalSpec: { activeSec: 30, restSec: 15, intervals: 3 },
          }),
        ],
      }),
    ])
    expect(s.sets[0]).toMatchObject({ kind: 'round', n: 1, workSec: 30 })
  })

  it('selects by date, by range and by count, newest first', () => {
    const mk = (id: string, date: string) =>
      session({ id, date, startedAt: Date.parse(date + 'T23:00:00Z'), entries: [entry('sq', [5])] })
    const all = [mk('a', '2026-12-01'), mk('b', '2026-12-05'), mk('c', '2026-12-08'), mk('empty', '2026-12-09')]
    all[3].entries = [entry('sq', [null])]
    expect(run(all).sessions.map((s: any) => s.id)).toEqual(['c', 'b', 'a'])
    expect(run(all, { sessions: 2 }).sessions.map((s: any) => s.id)).toEqual(['c', 'b'])
    expect(run(all, { date: '2026-12-05' }).sessions.map((s: any) => s.id)).toEqual(['b'])
    expect(run(all, { from: '2026-12-02' }).sessions.map((s: any) => s.id)).toEqual(['c', 'b'])
    expect(run(all, { to: '2026-12-05' }).sessions.map((s: any) => s.id)).toEqual(['b', 'a'])
    expect(run(all, { from: '2026-12-01', to: '2026-12-05' }).selection).toEqual({ from: '2026-12-01', to: '2026-12-05' })
    expect(run(all, { sessions: 999 }).selection).toEqual({ mostRecent: MAX_TIMELINE_SESSIONS })
  })

  it('rejects malformed dates with an error instead of throwing', () => {
    expect(run([], { date: '2026-13-01' }).error).toMatch(/date/)
    expect(run([], { date: 'yesterday' }).error).toMatch(/date/)
    expect(run([], { from: '2026-02-30' }).error).toMatch(/from/)
    expect(run([], { to: '12/09/2026' }).error).toMatch(/to/)
    expect(run([], { from: '2026-12-09', to: '2026-12-01' }).error).toMatch(/after/)
  })

  it('never throws on garbage', () => {
    const junk = [
      null,
      7,
      'x',
      { id: 'g1' },
      { id: 'g2', date: 'nope', startedAt: 'soon', entries: 'many' },
      { id: 'g3', date: '2026-12-09', startedAt: T0, entries: [null, 3, { exerciseId: 5, reps: 'lots' }, { exerciseId: 'sq', reps: [5, 5], setTimes: { 0: 1 } }] },
      { id: 'g4', date: '2026-12-09', startedAt: T0, entries: [{ exerciseId: 'sq', reps: [5, 5, 5], setTimes: [T0 + MIN], drops: [null, { reps: [4], setTimes: [T0 + 2 * MIN, T0 + 3 * MIN] }] }] },
    ]
    const bad = [undefined, null, {}, { sessions: 'x' }, { exercises: [null], sessions: junk, settings: 'kg' }]
    for (const d of bad) {
      expect(() => workoutTimeline(d as unknown as AppData, { now: NOW })).not.toThrow()
    }
    const r = workoutTimeline({ exercises: [null], sessions: junk, settings: 'kg' } as unknown as AppData, { now: NOW, sessions: 10 }) as any
    const g3 = r.sessions.find((s: any) => s.id === 'g3')
    expect(g3).toMatchObject({ clock: 'start only', untimedSets: 2, name: 'Workout' })
    const g4 = r.sessions.find((s: any) => s.id === 'g4')
    expect(g4).toMatchObject({ timedSets: 2, untimedSets: 2 })
    expect(g4.exercises[0].name).toBe('(deleted exercise)')
    expect(() => workoutTimeline(data([]), { now: new Date('garbage') })).not.toThrow()
    expect(() => workoutTimeline(data([]), undefined as any)).not.toThrow()
  })

  it('stays compact: no repeated exercise names per set', () => {
    const s = only([session({ entries: [entry('sq', [5, 5], [T0 + MIN, T0 + 3 * MIN])] })])
    expect(JSON.stringify(s.sets)).not.toContain('Back Squat')
  })
})
