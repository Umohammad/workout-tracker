import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  LEVEL_RULES,
  advance,
  curveCredit,
  decayRate,
  diminished,
  estimatedMax,
  freshState,
  intervalBase,
  levelFor,
  levelsMarkdown,
  muscleLevels,
  prBonus,
  rulesSummary,
  sessionMoment,
  train,
  xpForLevelStart,
  type LevelMuscle,
  type MuscleState,
} from '../api/_lib/levels'
import type { AppData, Exercise, MuscleGroup, Session, SessionEntry } from '../src/types'

// The synced blob, for the MCP test at the end.
const blob = new Map<string, string>()
vi.mock('@vercel/blob', () => ({
  put: vi.fn(),
  get: vi.fn(async (pathname: string) => {
    const body = blob.get(pathname)
    return body === undefined ? null : { statusCode: 200, stream: new Response(body).body, blob: {} }
  }),
}))

// ---------- tiny synthetic logs (never real data) ----------
const H = 3600 * 1000
const D = 24 * H
const T0 = Date.UTC(2026, 0, 5, 18) // a Monday evening, UTC
const dateOf = (t: number) => new Date(t).toISOString().slice(0, 10)

function ex(id: string, muscleGroup: MuscleGroup, type: Exercise['type'] = 'barbell', interval?: number): Exercise {
  return {
    id,
    name: id,
    type,
    muscleGroup,
    goal: interval ? { kind: 'interval', activeSec: interval, restSec: 30, intervals: 3 } : { kind: 'setsreps', sets: 3, reps: 10 },
  }
}

const EXS: Exercise[] = [
  ex('bench', 'Chest'),
  ex('fly', 'Chest', 'cable'),
  ex('row', 'Back'),
  ex('dead', 'Full Body'),
  ex('squat', 'Legs'),
  ex('push', 'Triceps', 'cable'),
  ex('curl', 'Biceps', 'dumbbell'),
  ex('dips', 'Triceps', 'calisthenics'),
  ex('plank', 'Core', 'calisthenics', 60),
  ex('short', 'Core', 'calisthenics', 10),
  ex('atw', 'Shoulders', 'dumbbell', 60),
]

const entry = (exerciseId: string, weight: number, reps: (number | null)[], extra: Partial<SessionEntry> = {}): SessionEntry => ({
  exerciseId,
  goalKind: 'setsreps',
  weight,
  targetSets: reps.length,
  targetReps: 10,
  reps,
  ...extra,
})

let n = 0
const session = (at: number, entries: SessionEntry[], extra: Partial<Session> = {}): Session => ({
  id: 's' + n++,
  workoutId: '',
  workoutName: '',
  date: dateOf(at),
  startedAt: at,
  finished: true,
  entries,
  notes: '',
  ...extra,
})

const log = (...sessions: Session[]): AppData => ({
  exercises: EXS,
  workouts: [],
  sessions,
  settings: { barWeight: 45, ezBarWeight: 25, plates: [], weightStep: 5, defaultTimerSec: 90, unit: 'lb' },
})

const m = (data: AppData, now: number, muscle: LevelMuscle) => muscleLevels(data, now).muscles.find(x => x.muscle === muscle)!

// ---------- credit ----------
describe('effort credit', () => {
  it('follows the curve: nothing below 50 %, full from 90 %', () => {
    expect(curveCredit(0.49)).toBe(0)
    expect(curveCredit(0.5)).toBe(0)
    expect(curveCredit(0.7)).toBeCloseTo(Math.pow(0.5, 1.5), 10)
    expect(curveCredit(0.9)).toBe(1)
    expect(curveCredit(1.3)).toBe(1)
    expect(curveCredit(NaN)).toBe(0)
  })

  it('scores benching 100 × 10 after a 150 × 10 best at about 0.27 of a set', () => {
    const r = estimatedMax(100, 10) / estimatedMax(150, 10)
    expect(r).toBeCloseTo(2 / 3, 10)
    expect(curveCredit(r)).toBeCloseTo(0.269, 3)
    const data = log(session(T0, [entry('bench', 150, [10])]), session(T0 + D, [entry('bench', 100, [10])]))
    expect(m(data, T0 + D, 'Chest').xp).toBeCloseTo(10 + 10 * Math.pow((2 / 3 - 0.5) / 0.4, 1.5), 6)
  })

  it('caps reps at 20 in the estimate', () => {
    expect(estimatedMax(100, 40)).toBe(estimatedMax(100, 20))
  })

  it('rates warm-ups on an established lift against earlier sessions', () => {
    const data = log(session(T0, [entry('bench', 150, [10])]), session(T0 + 2 * D, [entry('bench', 60, [10]), entry('bench', 150, [10])]))
    // 60 / 150 = 0.4 of the earlier best: no credit; the top set: one full set.
    expect(m(data, T0 + 2 * D, 'Chest').xp).toBeCloseTo(20, 10)
  })

  it('measures a set against the best so far this session, so later sets never take credit back', () => {
    // A new lift: 3 × 100 × 5, then 3 × 150 × 5 appended one set at a time.
    const reps: (number | null)[] = []
    let last = -1
    const xps: number[] = []
    for (let k = 0; k < 6; k++) {
      reps.push(5)
      const entries = [entry('bench', 100, reps.slice(0, 3))]
      if (reps.length > 3) entries.push(entry('bench', 150, reps.slice(3)))
      const xp = m(log(session(T0, entries)), T0, 'Chest').xp
      expect(xp).toBeGreaterThanOrEqual(last)
      last = xp
      xps.push(xp)
    }
    expect(xps[2]).toBeCloseTo(30, 10)
    expect(xps[5]).toBeCloseTo(60, 10)
  })

  it('keeps weight-0 and weighted sets of a loaded exercise apart', () => {
    // A forgotten weight, then the real thing: no giant PR bonus for the 70 lb sets.
    const forgot = log(session(T0, [entry('push', 0, [12, 12])]), session(T0 + 3 * D, [entry('push', 70, [12, 12])]))
    expect(m(forgot, T0 + 3 * D, 'Triceps').xp).toBeCloseTo(40, 10)
    // The reverse: weighted history, then a session logged at 0 still trains the muscle.
    const reverse = log(session(T0, [entry('push', 70, [12, 12])]), session(T0 + 3 * D, [entry('push', 0, [12, 12])]))
    const t = m(reverse, T0 + 3 * D, 'Triceps')
    expect(t.xp).toBeCloseTo(40, 10)
    expect(t.bar).toBe(1)
    // Weight-0 sets still compare with earlier weight-0 sets, on reps.
    const reps = log(session(T0, [entry('push', 0, [20])]), session(T0 + 3 * D, [entry('push', 0, [5])]))
    expect(m(reps, T0 + 3 * D, 'Triceps').xp).toBeCloseTo(10 + 10 * curveCredit((1 + 5 / 30) / (1 + 20 / 30)), 10)
  })

  it('counts a session that appears twice only once', () => {
    const s1 = session(T0, [entry('bench', 100, [10, 10])])
    expect(m(log(s1, { ...s1 }), T0, 'Chest').xp).toBeCloseTo(20, 10)
    // Without ids, both copies are kept.
    const a = { ...s1, id: '' }
    expect(m(log(a, { ...a }), T0, 'Chest').xp).toBeGreaterThan(20)
  })

  it('gives Glutes half of every Legs set, on top of full credit to Legs', () => {
    const r = muscleLevels(log(session(T0, [entry('squat', 200, [5])])), T0)
    const g = r.muscles.find(x => x.muscle === 'Glutes')!
    expect(r.muscles.find(x => x.muscle === 'Legs')!.xp).toBeCloseTo(10, 10)
    expect(g.xp).toBeCloseTo(5, 10)
    expect(g.bar).toBeCloseTo(0.25, 10)
    expect(LEVEL_RULES.secondary).toEqual({ Legs: { Glutes: 0.5 } })
  })

  it('adds a PR bonus for beating the earlier all-time best, capped at 0.5', () => {
    expect(prBonus(153, 150)).toBeCloseTo(0.1, 10)
    expect(prBonus(200, 150)).toBe(0.5)
    expect(prBonus(150, 150)).toBe(0)
    expect(prBonus(150, 0)).toBe(0)
    const data = log(session(T0, [entry('bench', 150, [10])]), session(T0 + 3 * D, [entry('bench', 155, [10])]))
    expect(m(data, T0 + 3 * D, 'Chest').xp).toBeCloseTo(10 + 10 * (1 + (155 / 150 - 1) * 5), 6)
  })

  it('gives a drop set at least half a set', () => {
    const data = log(session(T0, [entry('bench', 100, [10], { drops: [{ weight: 50, reps: [10] }] })]))
    expect(m(data, T0, 'Chest').xp).toBeCloseTo(15, 10)
  })

  it('scores interval rounds by length, and weighted ones against the earlier weight', () => {
    expect(intervalBase(60)).toBeCloseTo(1.2, 10)
    expect(intervalBase(10)).toBe(0.4)
    expect(intervalBase(45)).toBe(1)
    const round = (id: string, w: number, sec: number) =>
      entry(id, w, [1, 1, 0], { goalKind: 'interval', intervalSpec: { activeSec: sec, restSec: 30, intervals: 3 } })
    // Two done rounds of 60 s, unweighted: 2 × 1.2.
    expect(m(log(session(T0, [round('plank', 0, 60)])), T0, 'Core').xp).toBeCloseTo(24, 10)
    // No spec on the entry: the exercise's own goal (10 s) → clamped to 0.4.
    expect(m(log(session(T0, [entry('short', 0, [1], { goalKind: 'interval' })])), T0, 'Core').xp).toBeCloseTo(4, 10)
    // 25 lb then 20 lb: the second session's rounds are at 0.8 of the reference.
    const data = log(session(T0, [round('atw', 25, 60)]), session(T0 + 2 * D, [round('atw', 20, 60)]))
    const second = 2 * 1.2 * Math.pow(0.3 / 0.4, 1.5)
    expect(m(data, T0 + 2 * D, 'Shoulders').xp).toBeCloseTo(24 + 10 * second, 6)
  })

  it('splits a Full Body set across legs, back, glutes and core', () => {
    const data = log(session(T0, [entry('dead', 300, [5])]))
    const r = muscleLevels(data, T0)
    const xp = Object.fromEntries(r.muscles.map(x => [x.muscle, x.xp]))
    expect(xp).toMatchObject({ Legs: 5, Back: 5, Glutes: 5, Core: 2.5, Chest: 0 })
    expect(r.muscles.find(x => x.muscle === 'Legs')!.bar).toBeCloseTo(0.25, 10)
    expect(r.muscles.find(x => x.muscle === 'Chest')!.status).toBe('untrained')
  })

  it('counts calisthenics with a nominal bodyweight, and zero-weight work on reps', () => {
    // 150 + 0 for 10 reps vs 150 + 0 for 5: 175 / 200 = 0.875 → most of a set.
    const data = log(session(T0, [entry('dips', 0, [10])]), session(T0 + D, [entry('dips', 0, [5])]))
    expect(m(data, T0 + D, 'Triceps').xp).toBeCloseTo(10 + 10 * curveCredit(175 / 200), 6)
    // A cable stack logged at 0: compares on reps alone.
    const flat = log(session(T0, [entry('fly', 0, [12, 12])]))
    expect(m(flat, T0, 'Chest').xp).toBeCloseTo(20, 10)
  })

  it('applies diminishing returns per session and muscle, in time order', () => {
    expect(diminished(0, 8)).toBe(8)
    expect(diminished(7, 2)).toBeCloseTo(1.5, 10)
    expect(diminished(11, 2)).toBeCloseTo(0.5 + 0.2, 10)
    const fourteen = Array.from({ length: 14 }, () => 10)
    const data = log(session(T0, [entry('bench', 100, fourteen)]))
    expect(m(data, T0, 'Chest').xp).toBeCloseTo(10 * (8 + 4 * 0.5 + 2 * 0.2), 6)
    // A new session starts the count again.
    const two = log(session(T0, [entry('bench', 100, fourteen)]), session(T0 + D, [entry('bench', 100, [10])]))
    expect(m(two, T0 + D, 'Chest').xp).toBeCloseTo(104 + 10, 6)
  })
})

// ---------- levels ----------
describe('levels', () => {
  it('costs 100 + 25 × (n − 1) per level', () => {
    expect([2, 3, 4, 5, 10, 20].map(xpForLevelStart)).toEqual([100, 225, 375, 550, 1800, 6175])
    expect(levelFor(0)).toEqual({ level: 1, into: 0, cost: 100 })
    expect(levelFor(99.99).level).toBe(1)
    expect(levelFor(100)).toEqual({ level: 2, into: 0, cost: 125 })
    expect(levelFor(1800).level).toBe(10)
    expect(levelFor(6174).level).toBe(19)
  })

  it('gives the rebuild bonus only up to the old peak', () => {
    const st: MuscleState = { ...freshState(), trained: true, xp: 50, peak: 60, bar: 0.5 }
    const after = train(st, T0, 1, 1)
    // 10 XP: the first 10/1.5 of it rebuilds 10 XP, the remaining 3.33 counts once.
    expect(after.xp).toBeCloseTo(60 + 10 - 10 / 1.5, 10)
    expect(after.peak).toBeCloseTo(after.xp, 10)
    const small = train(st, T0, 0.5, 0.5)
    expect(small.xp).toBeCloseTo(57.5, 10)
    expect(small.peak).toBe(60)
  })
})

// ---------- the bar ----------
describe('consistency bar', () => {
  const twoHard = log(session(T0, [entry('bench', 100, [10, 10])]))

  it('fills by half a hard set each and drains over 7 days', () => {
    expect(m(log(session(T0, [entry('bench', 100, [10])])), T0, 'Chest').bar).toBeCloseTo(0.5, 10)
    expect(m(twoHard, T0, 'Chest').bar).toBe(1)
    expect(m(twoHard, T0 + 42 * H, 'Chest').bar).toBeCloseTo(0.75, 10)
    expect(m(twoHard, T0 + 42 * H, 'Chest').hoursLeft).toBeCloseTo(126, 6)
  })

  it('reports each status at its boundaries', () => {
    const at = (hoursLeft: number) => m(twoHard, T0 + (168 - hoursLeft) * H, 'Chest').status
    expect(at(168)).toBe('fresh')
    expect(at(120.01)).toBe('fresh')
    expect(at(120)).toBe('ready')
    expect(at(72)).toBe('ready')
    expect(at(71.99)).toBe('due')
    expect(at(24)).toBe('due')
    expect(at(23.99)).toBe('at_risk')
    expect(at(0.01)).toBe('at_risk')
    expect(at(0)).toBe('decaying')
    expect(m(twoHard, T0, 'Back').status).toBe('untrained')
  })

  it('flags anything with 48 h or less, most urgent first', () => {
    const data = log(session(T0, [entry('bench', 100, [10, 10])]), session(T0 + 1.5 * D, [entry('row', 100, [10, 10])]))
    const r = muscleLevels(data, T0 + 6.9 * D)
    expect(r.attention.map(x => x.muscle)).toEqual(['Chest', 'Back'])
    expect(muscleLevels(data, T0 + 8 * D).attention[0].status).toBe('decaying')
    expect(muscleLevels(data, T0 + 3 * D).attention).toEqual([])
  })

  it('says when XP loss starts', () => {
    expect(m(twoHard, T0 + D, 'Chest').decayStartsAt).toBe(T0 + 7 * D)
    expect(m(twoHard, T0 + 9 * D, 'Chest').decayStartsAt).toBe(T0 + 7 * D)
    expect(m(twoHard, T0, 'Back').decayStartsAt).toBeNull()
  })
})

// ---------- decay ----------
describe('decay', () => {
  // Eight hard sets: 80 XP, bar full, empty at day 7.
  const eight = log(session(T0, [entry('bench', 100, Array(8).fill(10))]))
  const empty = T0 + 7 * D

  it('loses 0.5 % a day for the first week, compounding', () => {
    expect(decayRate(0)).toBe(0.005)
    expect(decayRate(7)).toBe(0.01)
    expect(decayRate(14)).toBe(0.015)
    const c = m(eight, empty + 3 * D, 'Chest')
    expect(c.xp).toBeCloseTo(80 * Math.pow(0.995, 3), 8)
    expect(c.lossRatePerDay).toBe(0.005)
    expect(c.xpLostToDecay).toBeCloseTo(80 - 80 * Math.pow(0.995, 3), 8)
  })

  it('integrates exactly across the tier boundaries', () => {
    expect(m(eight, empty + 10 * D, 'Chest').xp).toBeCloseTo(80 * Math.pow(0.995, 7) * Math.pow(0.99, 3), 8)
    const c = m(eight, empty + 16 * D, 'Chest')
    expect(c.xp).toBeCloseTo(80 * Math.pow(0.995, 7) * Math.pow(0.99, 7) * Math.pow(0.985, 2), 8)
    expect(c.lossRatePerDay).toBe(0.015)
  })

  it('never falls below half the peak, and calls that calm, not urgent', () => {
    const r = muscleLevels(eight, empty + 400 * D)
    const c = r.muscles.find(x => x.muscle === 'Chest')!
    expect(c.xp).toBeCloseTo(40, 8)
    expect(c.atFloor).toBe(true)
    expect(c.status).toBe('at_floor')
    expect(r.attention).toEqual([])
    const md = levelsMarkdown(eight, empty + 400 * D)
    expect(md).not.toContain('prioritise Chest')
    expect(md).toContain('At their floor (50 % of peak, losing nothing more): Chest.')
    expect(c.lossRatePerDay).toBe(0)
    expect(c.xpLostToDecay).toBeCloseTo(40, 8)
    expect(c.rebuilding).toBe(true)
    expect(c.level).toBe(1)
  })

  it('lets levels go down', () => {
    // 12 hard sets in one go: 8 + 4 × 0.5 = 10 effective = 100 XP = level 2.
    const data = log(session(T0, [entry('bench', 100, Array(12).fill(10))]))
    expect(m(data, T0, 'Chest').level).toBe(2)
    expect(m(data, empty + D, 'Chest').level).toBe(1)
  })

  it('rebuilds lost XP at ×1.5 up to the old peak', () => {
    const data = log(session(T0, [entry('bench', 100, Array(8).fill(10))]), session(empty + 400 * D, [entry('bench', 100, [10])]))
    // At the floor (40) after the layoff; one full set: 10 × 1.5 = 15.
    expect(m(data, empty + 400 * D, 'Chest').xp).toBeCloseTo(55, 6)
  })

  it('does not reset the neglect clock on a token set, only on a full bar', () => {
    let st: MuscleState = { ...freshState(), trained: true, xp: 100, peak: 100, bar: 0, neglectDays: 9 }
    st = train(st, T0, 0.2, 0.2)
    expect(st.bar).toBeCloseTo(0.1, 10)
    expect(st.neglectDays).toBe(9)
    // 2 XP gained. The 0.1 bar lasts 16.8 h; the rest of the day decays at the 1 % tier.
    const next = advance(st, T0, T0 + D)
    expect(next.xp).toBeCloseTo(102 * Math.pow(0.99, (24 - 16.8) / 24), 8)
    expect(next.neglectDays).toBeCloseTo(9 + 7.2 / 24, 10)
    const full = train(next, T0 + D, 2, 2)
    expect(full.bar).toBe(1)
    expect(full.neglectDays).toBe(0)
  })

  it('advancing in one step or many gives the same state', () => {
    const st: MuscleState = { ...freshState(), trained: true, xp: 300, peak: 320, bar: 0.4, neglectDays: 5 }
    const end = T0 + 30 * D
    const once = advance(st, T0, end)
    let many = st
    let t = T0
    for (const step of [3.3 * H, 2 * D, 0.5 * D, 7 * D + 13 * H, 11 * D, 9 * H]) {
      many = advance(many, t, t + step)
      t += step
    }
    many = advance(many, t, end)
    expect(many.xp).toBeCloseTo(once.xp, 9)
    expect(many.lost).toBeCloseTo(once.lost, 9)
    expect(many.neglectDays).toBeCloseTo(once.neglectDays, 9)
    expect(many.bar).toBe(once.bar)
  })
})

// ---------- reading the log ----------
describe('reading the log', () => {
  it('shows untrained muscles with nothing to lose', () => {
    const r = muscleLevels(log(), T0)
    expect(r.muscles.map(x => x.muscle)).toEqual(['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Glutes', 'Core'])
    expect(r.muscles.every(x => x.status === 'untrained' && x.level === 1 && x.xp === 0)).toBe(true)
    expect(r.attention).toEqual([])
  })

  it('counts in-progress sessions and ignores unlogged slots, deleted exercises and the future', () => {
    const data = log(
      session(T0, [entry('bench', 100, [10, null, 0]), entry('gone', 100, [10])], { finished: false }),
      session(T0 + 5 * D, [entry('row', 100, [10])])
    )
    const r = muscleLevels(data, T0 + H)
    expect(r.muscles.find(x => x.muscle === 'Chest')!.xp).toBe(10)
    expect(r.muscles.find(x => x.muscle === 'Back')!.status).toBe('untrained')
  })

  it('uses set times when present and plausible', () => {
    const data = log(
      session(T0, [entry('bench', 100, [10, 10], { setTimes: [T0 + H, T0 + 2 * H] }), entry('row', 100, [10], { setTimes: [5] })])
    )
    const r = muscleLevels(data, T0 + 3 * H)
    expect(r.muscles.find(x => x.muscle === 'Chest')!.lastTrainedAt).toBe(T0 + 2 * H)
    expect(r.muscles.find(x => x.muscle === 'Back')!.lastTrainedAt).toBe(T0)
    // Between the two sets only the first has happened.
    expect(m(data, T0 + 1.5 * H, 'Chest').sets7d).toBe(1)
  })

  it('falls back to noon on the day for an implausible start', () => {
    const s = session(T0, [], { date: '2026-01-05', startedAt: Date.UTC(2026, 2, 1) })
    expect(sessionMoment(s)).toBe(Date.UTC(2026, 0, 5, 12))
    expect(sessionMoment({ ...s, utcOffsetMin: -360 })).toBe(Date.UTC(2026, 0, 5, 18))
    expect(sessionMoment({ ...s, startedAt: Date.UTC(2026, 0, 6, 2) })).toBe(Date.UTC(2026, 0, 6, 2))
  })

  it('lets the reference relax after 120 days off an exercise', () => {
    const data = log(session(T0, [entry('bench', 200, [10])]), session(T0 + 130 * D, [entry('bench', 100, [10])]))
    // Before: 10 XP, decayed to the floor of 5 over the layoff.
    expect(m(log(session(T0, [entry('bench', 200, [10])])), T0 + 130 * D, 'Chest').xp).toBeCloseTo(5, 6)
    // 200 is outside the window, so today's 100 is the reference and earns a
    // full set: 5 back to the peak at ×1.5, then the rest at face value.
    expect(m(data, T0 + 130 * D, 'Chest').xp).toBeCloseTo(10 + 10 - 5 / 1.5, 6)
    // Inside the window it would have been measured against 200 and earned nothing.
    const soon = log(session(T0, [entry('bench', 200, [10])]), session(T0 + 100 * D, [entry('bench', 100, [10])]))
    expect(m(soon, T0 + 100 * D, 'Chest').xp).toBeCloseTo(5, 6)
  })

  it('never throws on garbage', () => {
    const junk = [
      null,
      undefined,
      {},
      { sessions: 'x', exercises: 5 },
      { exercises: EXS, sessions: [null, 1, { entries: 'no' }, { date: 'bad', startedAt: 'x', entries: [null, { exerciseId: 'bench', reps: 'abc' }] }] },
      { exercises: [{ id: 'bench', muscleGroup: 'Wings' }], sessions: [session(T0, [entry('bench', 100, [10])])] },
      log(session(T0, [entry('bench', NaN, [10, Infinity as unknown as number], { setTimes: 'x' as never, drops: [null as never, { weight: -5, reps: [3] }] })])),
    ]
    for (const d of junk) {
      expect(() => muscleLevels(d as unknown as AppData, T0 + D)).not.toThrow()
      expect(() => levelsMarkdown(d as unknown as AppData, T0 + D)).not.toThrow()
    }
  })

  it('is a pure function of the log and the time', () => {
    const data = log(
      session(T0, [entry('bench', 100, [10, 10, 10]), entry('dead', 300, [5, 5])]),
      session(T0 + 9 * D, [entry('row', 120, [8, 8])]),
      session(T0 + 30 * D, [entry('bench', 105, [10, 9])])
    )
    const frozen = JSON.stringify(data)
    const end = T0 + 45 * D
    const once = muscleLevels(data, end)
    for (let t = T0; t < end; t += 0.7 * D) muscleLevels(data, t)
    expect(muscleLevels(data, end)).toEqual(once)
    expect(JSON.stringify(data)).toBe(frozen)
  })
})

describe('words', () => {
  it('derives the explanation from the rules', () => {
    const text = rulesSummary().join(' ')
    expect(text).toContain('Any set that earns credit stops the loss')
    expect(text).toContain('Legs sets also count 50 % toward Glutes')
    expect(text).toContain(`${LEVEL_RULES.barDays} days`)
    expect(text).toContain('0.5 %')
    expect(text).toContain('×1.5')
  })

  it('writes a table and a needs-attention list for the coach', () => {
    const data = log(session(T0, [entry('bench', 100, [10, 10])]), session(T0 + 5 * D, [entry('row', 100, [10, 10])]))
    const md = levelsMarkdown(data, T0 + 7.5 * D)
    expect(md).toContain('# Muscle levels')
    expect(md).toMatch(/\| Chest \| 1 \| 20 .*\| LOSING XP \|/)
    expect(md).toMatch(/## Needs attention\n\n- Chest: losing 0\.5 % of its XP a day/)
    expect(md).toContain('**Next workouts:** prioritise Chest')
    expect(levelsMarkdown(log(), T0)).toContain('- Nothing:')
  })
})

describe('what the coach is told to train', () => {
  it('does not ask for a muscle trained hours ago just because its bar is low', () => {
    // One hard Legs set this morning: half a bar, "due" by the evening.
    const data = log(session(T0, [entry('squat', 200, [5])]), session(T0 - 10 * D, [entry('row', 100, [10, 10])]))
    const at = T0 + 13 * H
    expect(m(data, at, 'Legs').status).toBe('due')
    const line = levelsMarkdown(data, at).split('**Next workouts:** ')[1]
    expect(line).toMatch(/^prioritise Back \(about to lose, or losing, XP\)/)
    expect(line).not.toMatch(/prioritise[^;]*Legs/)
    expect(line).toContain('trained in the last 48 h, so still recovering and can wait: Legs, Glutes')
    expect(line).toContain('more than a token set next time')
  })
})

describe('get_muscle_levels over MCP', () => {
  it('returns the table for the synced log, as of the time of the call', async () => {
    const mcp = await import('../api/mcp.js')
    const recent = Date.now() - 2 * D
    blob.set('progress/latest.json', JSON.stringify({ syncedAt: new Date().toISOString(), data: log(session(recent, [entry('bench', 100, [10, 10])])) }))
    const client = new Client({ name: 'test', version: '1.0.0' })
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init)
      return req.method === 'POST' ? mcp.POST(req) : req.method === 'DELETE' ? mcp.DELETE(req) : mcp.GET(req)
    }
    await client.connect(new StreamableHTTPClientTransport(new URL('https://w.test/api/mcp'), { fetch: fetchImpl as typeof fetch }))
    expect(client.getInstructions()).toContain('get_muscle_levels')
    const res = (await client.callTool({ name: 'get_muscle_levels', arguments: {} })) as { content: { text: string }[] }
    const text = res.content[0].text
    expect(text).toMatch(/^Live data\./)
    expect(text).toContain('# Muscle levels')
    expect(text).toMatch(/\| Chest \| 1 \| 20 \(20\/100\) \| 71 % \| 5 d \| ready \|/)
    expect(text).toMatch(/\| Back \| 1 \| 0 .*\| not trained yet \|/)
  })
})
