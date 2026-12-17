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
  milestone,
  muscleLevels,
  rulesSummary,
  sessionMoment,
  train,
  xpForLevelStart,
  type LevelMuscle,
  type MuscleState,
} from '../api/_lib/levels'
import { MUSCLE_GROUPS, currentMuscleGroup, withCurrentGroups, type AppData, type Exercise, type MuscleGroup, type Session, type SessionEntry } from '../src/types'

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
  it('follows the curve: nothing below 50 %, full from 85 %', () => {
    expect(curveCredit(0.49)).toBe(0)
    expect(curveCredit(0.5)).toBe(0)
    expect(curveCredit(0.7)).toBeCloseTo(Math.pow(0.2 / 0.35, 1.5), 10)
    expect(curveCredit(0.849)).toBeLessThan(1)
    expect(curveCredit(0.85)).toBe(1)
    expect(curveCredit(1.3)).toBe(1)
    expect(curveCredit(NaN)).toBe(0)
  })

  it('scores benching 100 × 10 after a 150 × 10 best at about a third of a set', () => {
    const r = estimatedMax(100, 10) / estimatedMax(150, 10)
    expect(r).toBeCloseTo(2 / 3, 10)
    expect(curveCredit(r)).toBeCloseTo(0.329, 3)
    const data = log(session(T0, [entry('bench', 150, [10])]), session(T0 + D, [entry('bench', 100, [10])]))
    expect(m(data, T0 + D, 'Chest').xp).toBeCloseTo(10 + 10 * Math.pow((2 / 3 - 0.5) / 0.35, 1.5), 6)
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
    // A forgotten weight, then the real thing: the 70 lb sets start their own track.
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

  it('counts glute work as Legs, including exercises still tagged Glutes from before the merge', () => {
    expect(MUSCLE_GROUPS).not.toContain('Glutes')
    const thrust = { ...ex('thrust', 'Legs'), muscleGroup: 'Glutes' } as unknown as Exercise
    const data = { ...log(session(T0, [entry('thrust', 200, [10])])), exercises: [...EXS, thrust] }
    const r = muscleLevels(data, T0)
    expect(r.muscles.map(x => x.muscle)).not.toContain('Glutes')
    expect(r.muscles.find(x => x.muscle === 'Legs')!.xp).toBeCloseTo(10, 10)
    // Stored data moves to the new group when it is read.
    expect(withCurrentGroups(data).exercises.find(e => e.id === 'thrust')!.muscleGroup).toBe('Legs')
    const plain = log()
    expect(withCurrentGroups(plain)).toBe(plain)
    // Only real merged names move; built-in object keys are just unknown groups.
    for (const g of ['toString', 'constructor', '__proto__']) expect(currentMuscleGroup(g)).toBe(g)
  })

  it('gives no bonus for a one-off heavier set: that is what milestones are for', () => {
    const data = log(session(T0, [entry('bench', 150, [10])]), session(T0 + 3 * D, [entry('bench', 200, [10])]))
    expect(m(data, T0 + 3 * D, 'Chest').xp).toBeCloseTo(20, 10)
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
    const second = 2 * 1.2 * Math.pow(0.3 / 0.35, 1.5)
    expect(m(data, T0 + 2 * D, 'Shoulders').xp).toBeCloseTo(24 + 10 * second, 6)
  })

  it('splits a Full Body set across legs, back and core', () => {
    const data = log(session(T0, [entry('dead', 300, [5])]))
    const r = muscleLevels(data, T0)
    const xp = Object.fromEntries(r.muscles.map(x => [x.muscle, x.xp]))
    expect(xp).toMatchObject({ Legs: 7.5, Back: 5, Core: 2.5, Chest: 0 })
    expect(r.muscles.find(x => x.muscle === 'Legs')!.bar).toBeCloseTo(0.375, 10)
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

  it('applies diminishing returns per session and per week, at the lower of the two', () => {
    expect(diminished(0, 0, 8)).toBe(8)
    expect(diminished(7, 0, 2)).toBeCloseTo(1.5, 10)
    expect(diminished(11, 0, 2)).toBeCloseTo(0.5 + 0.2, 10)
    expect(diminished(0, 11, 2)).toBeCloseTo(1.5, 10)
    expect(diminished(0, 15, 2)).toBeCloseTo(0.5 + 0.2, 10)
    expect(diminished(7, 11, 2)).toBeCloseTo(1 + 0.5, 10)
    const fourteen = Array.from({ length: 14 }, () => 10)
    const data = log(session(T0, [entry('bench', 100, fourteen)]))
    expect(m(data, T0, 'Chest').xp).toBeCloseTo(10 * (8 + 4 * 0.5 + 2 * 0.2), 6)
    // The next day a new workout starts the session count again, but the week
    // already holds 14 sets: the next one counts at half.
    const two = log(session(T0, [entry('bench', 100, fourteen)]), session(T0 + D, [entry('bench', 100, [10])]))
    expect(m(two, T0 + D, 'Chest').xp).toBeCloseTo(104 + 5, 6)
    // A week later the window has moved on and a set counts in full again.
    const later = log(session(T0, [entry('bench', 100, fourteen)]), session(T0 + 7 * D + H, [entry('bench', 100, [10])]))
    expect(m(later, T0 + 7 * D + H, 'Chest').xp - m(later, T0 + 7 * D, 'Chest').xp).toBeGreaterThan(9.9)
  })

  it('counts only sets already done in the 7 days, even when sessions overlap', () => {
    // A is left open and its 12 sets are logged the next morning; B starts 2 h
    // after A. B's sets come first in time, so none of A's count against them.
    const twelve = Array(12).fill(10)
    const a = session(T0, [entry('bench', 100, twelve, { setTimes: twelve.map((_, i) => T0 + 20 * H + i * 60000) })], { finished: false })
    const b = session(T0 + 2 * H, [entry('bench', 100, [10, 10, 10, 10])])
    expect(m(log(a, b), T0 + 21 * H, 'Chest').xp).toBeCloseTo(10 * (8 + 4 * 0.5) + 40, 6)
  })

  it('reports the weekly target and what is left of it', () => {
    const data = log(session(T0, [entry('bench', 100, [10, 10, 10, 10])]))
    const c = m(data, T0 + H, 'Chest')
    expect(c.weeklyTarget).toBe(LEVEL_RULES.weeklyTarget.Chest)
    expect(c.effectiveSets7d).toBeCloseTo(4, 10)
    expect(c.weeklyRemaining).toBeCloseTo(LEVEL_RULES.weeklyTarget.Chest - 4, 10)
    expect(m(data, T0 + 8 * D, 'Chest').weeklyRemaining).toBe(LEVEL_RULES.weeklyTarget.Chest)
  })
})

// ---------- levels ----------
describe('levels', () => {
  it('costs 200 + 40 × (n − 1) per level', () => {
    expect([2, 3, 4, 5, 10, 20].map(xpForLevelStart)).toEqual([200, 440, 720, 1040, 3240, 10640])
    expect(levelFor(0)).toEqual({ level: 1, into: 0, cost: 200 })
    expect(levelFor(199.99).level).toBe(1)
    expect(levelFor(200)).toEqual({ level: 2, into: 0, cost: 240 })
    expect(levelFor(3240).level).toBe(10)
    expect(levelFor(10639).level).toBe(19)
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
    expect(decayRate(7)).toBe(0.0075)
    expect(decayRate(14)).toBe(0.01)
    const c = m(eight, empty + 3 * D, 'Chest')
    expect(c.xp).toBeCloseTo(80 * Math.pow(0.995, 3), 8)
    expect(c.lossRatePerDay).toBe(0.005)
    expect(c.xpLostToDecay).toBeCloseTo(80 - 80 * Math.pow(0.995, 3), 8)
  })

  it('integrates exactly across the tier boundaries', () => {
    expect(m(eight, empty + 10 * D, 'Chest').xp).toBeCloseTo(80 * Math.pow(0.995, 7) * Math.pow(0.9925, 3), 8)
    const c = m(eight, empty + 16 * D, 'Chest')
    expect(c.xp).toBeCloseTo(80 * Math.pow(0.995, 7) * Math.pow(0.9925, 7) * Math.pow(0.99, 2), 8)
    expect(c.lossRatePerDay).toBe(0.01)
  })

  it('never loses more than 10 XP a day, then compounds once below the knee', () => {
    const st: MuscleState = { ...freshState(), trained: true, xp: 3000, peak: 3000, bar: 0 }
    // 0.5 % of 3000 is 15 a day: capped at 10.
    expect(advance(st, T0, T0 + 10 * D).xp).toBeCloseTo(2900, 8)
    // The knee for the first tier: 10 / -ln(0.995) ≈ 1995 XP.
    const knee = 10 / -Math.log1p(-0.005)
    const near: MuscleState = { ...st, xp: knee + 20, peak: 3000 }
    expect(advance(near, T0, T0 + 5 * D).xp).toBeCloseTo(knee * Math.pow(0.995, 3), 6)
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
    const st: MuscleState = { ...freshState(), trained: true, xp: 210, peak: 210, bar: 0 }
    expect(levelFor(advance(st, T0, T0 + 5 * D).xp).level).toBe(2)
    expect(levelFor(advance(st, T0, T0 + 10 * D).xp).level).toBe(1)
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
    // 2 XP gained. The 0.1 bar lasts 16.8 h; the rest of the day decays at the 0.75 % tier.
    const next = advance(st, T0, T0 + D)
    expect(next.xp).toBeCloseTo(102 * Math.pow(0.9925, (24 - 16.8) / 24), 8)
    expect(next.neglectDays).toBeCloseTo(9 + 7.2 / 24, 10)
    const full = train(next, T0 + D, 2, 2)
    expect(full.bar).toBe(1)
    expect(full.neglectDays).toBe(0)
  })

  it('advancing in one step or many gives the same state', () => {
    // High enough to start on the capped straight line, and long enough to reach the floor.
    const st: MuscleState = { ...freshState(), trained: true, xp: 2300, peak: 2400, bar: 0.4, neglectDays: 5 }
    const end = T0 + 300 * D
    const once = advance(st, T0, end)
    let many = st
    let t = T0
    for (const step of [3.3 * H, 2 * D, 0.5 * D, 7 * D + 13 * H, 11 * D, 9 * H, 40 * D, 0.1 * D, 100 * D]) {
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
    expect(r.muscles.map(x => x.muscle)).toEqual(['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Core'])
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

// ---------- milestones ----------
describe('milestones', () => {
  // Two working sets of bench per workout, untimed, four days apart.
  const workout = (day: number, weight: number, extra: Partial<Session> = {}, entryExtra: Partial<SessionEntry> = {}) =>
    session(T0 + day * D, [entry('bench', weight, [5, 5], entryExtra)], extra)
  const chest = (data: AppData, day: number) => m(data, T0 + day * D + H, 'Chest')

  it('pays out once a gain over the baseline is repeated', () => {
    // Two workouts set the baseline at 100, then 105 twice: +5 %, confirmed.
    const data = log(workout(0, 100), workout(4, 100), workout(8, 105), workout(12, 105))
    const c = chest(data, 12)
    expect(c.milestoneCount).toBe(1)
    expect(c.xpFromMilestones).toBe(LEVEL_RULES.milestone.xp)
    expect(c.milestones[0]).toMatchObject({ exercise: 'bench', xp: 20, at: T0 + 12 * D })
    expect(c.milestones[0].gain).toBeCloseTo(0.05, 10)
    // A single heavier workout is only a candidate.
    expect(chest(log(workout(0, 100), workout(4, 100), workout(8, 105)), 8).milestoneCount).toBe(0)
    expect(levelsMarkdown(data, T0 + 12 * D + H)).toContain('## Milestones, last 90 days')
  })

  it('needs the gain to clear 3.5 % and the repeat to come within 56 days', () => {
    expect(chest(log(workout(0, 100), workout(4, 100), workout(8, 103), workout(12, 103)), 12).milestoneCount).toBe(0)
    expect(chest(log(workout(0, 100), workout(4, 100), workout(8, 105), workout(70, 105)), 70).milestoneCount).toBe(0)
    // The later workout becomes the new candidate, and confirms with the next.
    expect(chest(log(workout(0, 100), workout(4, 100), workout(8, 105), workout(70, 105), workout(74, 105)), 74).milestoneCount).toBe(1)
  })

  it('ignores unfinished workouts and compares only like with like', () => {
    expect(chest(log(workout(0, 100), workout(4, 100), workout(8, 105), workout(12, 105, { finished: false })), 12).milestoneCount).toBe(0)
    // A timed workout is a different point of comparison from untimed history.
    const timed = workout(12, 105, {}, { setTimes: [T0 + 12 * D + 60000, T0 + 12 * D + 120000] })
    expect(chest(log(workout(0, 100), workout(4, 100), workout(8, 105), timed), 12).milestoneCount).toBe(0)
  })

  it('counts sets after a weight change up (or to the same weight) as working sets, but not a drop', () => {
    // Warm-ups at 60, then the weight goes up for the working sets.
    const up = (day: number, top: number) => session(T0 + day * D, [entry('bench', 60, [5, 5], { drops: [{ weight: top, reps: [5, 5] }] })])
    expect(chest(log(up(0, 100), up(4, 100), up(8, 105), up(12, 105)), 12).milestoneCount).toBe(1)
    // Same weight split across the strip: still ordinary sets.
    const split = (day: number, w: number) => session(T0 + day * D, [entry('bench', w, [5], { drops: [{ weight: w, reps: [5] }] })])
    expect(chest(log(split(0, 100), split(4, 100), split(8, 105), split(12, 105)), 12).milestoneCount).toBe(1)
    // A heavy single (too few reps to compare), then lighter drop sets: drops stay out.
    const drop = (day: number, w: number) => session(T0 + day * D, [entry('bench', 140, [1], { drops: [{ weight: w, reps: [5, 5] }] })])
    expect(chest(log(drop(0, 100), drop(4, 100), drop(8, 105), drop(12, 105)), 12).milestoneCount).toBe(0)
  })

  it('leaves warm-ups out of the comparison', () => {
    const w = (day: number, warm: number) => session(T0 + day * D, [entry('bench', warm, [5, 5]), entry('bench', 100, [5, 5])])
    expect(chest(log(w(0, 60), w(4, 60), w(8, 70), w(12, 70)), 12).milestoneCount).toBe(0)
  })

  it('compares a lift only with workouts where it came at the same point', () => {
    const timed = (day: number, weight: number, flyFirst: boolean) => {
      const t = T0 + day * D
      const at = (i: number) => t + i * 60000
      const entries = flyFirst ? [entry('fly', 50, [10, 10, 10], { setTimes: [at(0), at(1), at(2)] })] : []
      entries.push(entry('bench', weight, [5, 5], { setTimes: [at(3), at(4)] }))
      return session(t, entries)
    }
    // Fresh in the first two, after three fly sets in the next two: different contexts.
    expect(chest(log(timed(0, 100, false), timed(4, 100, false), timed(8, 105, true), timed(12, 105, true)), 12).milestoneCount).toBe(0)
    expect(chest(log(timed(0, 100, false), timed(4, 100, false), timed(8, 105, false), timed(12, 105, false)), 12).milestoneCount).toBe(1)
  })

  it('gives Full Body milestones to Legs', () => {
    const dl = (day: number, weight: number) => session(T0 + day * D, [entry('dead', weight, [5, 5])])
    const r = muscleLevels(log(dl(0, 300), dl(4, 300), dl(8, 315), dl(12, 315)), T0 + 12 * D + H)
    expect(r.muscles.find(x => x.muscle === 'Legs')!.milestoneCount).toBe(1)
    expect(r.muscles.find(x => x.muscle === 'Back')!.milestoneCount).toBe(0)
  })

  it('pays one milestone per muscle a month through a real log', () => {
    // Bench confirms on day 12; fly confirms on day 20, inside the cooldown.
    const both = (day: number, b: number, f: number) => session(T0 + day * D, [entry('bench', b, [5, 5]), entry('fly', f, [10, 10])])
    const data = log(both(0, 100, 50), both(4, 100, 50), both(8, 105, 50), both(12, 105, 50), both(16, 105, 53), both(20, 105, 53))
    expect(chest(data, 20).milestoneCount).toBe(1)
  })

  it('pays at most once a month per muscle, and not while rebuilding', () => {
    const st: MuscleState = { ...freshState(), trained: true, xp: 100, peak: 100 }
    const one = milestone(st, T0, 'bench', 0.05)
    expect(one.xp).toBe(120)
    expect(milestone(one, T0 + 27 * D, 'bench', 0.05)).toBe(one)
    expect(milestone(one, T0 + 28 * D, 'bench', 0.05).xp).toBe(140)
    const rebuilding: MuscleState = { ...st, xp: 80 }
    expect(milestone(rebuilding, T0, 'bench', 0.05)).toBe(rebuilding)
  })
})

describe('words', () => {
  it('derives the explanation from the rules', () => {
    const text = rulesSummary().join(' ')
    expect(text).toContain('Any set that earns credit stops the loss')
    expect(text).toContain('Glute work counts as Legs')
    expect(text).toContain('never more than 10 XP a day')
    expect(text).toContain('Milestones:')
    expect(text).toContain('Weekly targets: Chest 6')
    expect(text).toContain(`${LEVEL_RULES.barDays} days`)
    expect(text).toContain('0.5 %')
    expect(text).toContain('×1.5')
  })

  it('writes a table and a needs-attention list for the coach', () => {
    const data = log(session(T0, [entry('bench', 100, [10, 10])]), session(T0 + 5 * D, [entry('row', 100, [10, 10])]))
    const md = levelsMarkdown(data, T0 + 7.5 * D)
    expect(md).toContain('# Muscle levels')
    expect(md).toMatch(/\| Chest \| 1 \| 20 .*\| LOSING XP \|/)
    expect(md).toMatch(/## Needs attention\n\n- Chest: losing under 1 XP a day \(0\.5 %; /)
    expect(md).toContain('short of the weekly target over the last 7 days: Chest (0 of 6)')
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
    expect(line).toContain('trained in the last 48 h, so still recovering and can wait: Legs')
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
    expect(text).toMatch(/\| Chest \| 1 \| 20 \(20\/200\) \| 71 % \| 5 d \| ready \| .* \| 2 \/ 6 \(2 logged\) \| 0 \|/)
    expect(text).toMatch(/\| Back \| 1 \| 0 .*\| not trained yet \|/)
  })
})
