// Muscle levels: a level per muscle group that grows with hard training volume,
// and a consistency bar that drains while the muscle goes untrained and costs
// XP once it is empty (think of the stat system in the GTA games).
//
// Nothing here is stored. Everything is a pure function of the workout log and
// the time you ask: the whole history is replayed in time order up to `now`.
// The phone and the MCP server run this same file on the same data, so the app
// and a coach always see the same numbers, and there is nothing to migrate or
// to get out of step. That also means every rule lives in LEVEL_RULES below:
// change a constant and all of history is re-scored with it.
import type { AppData, Exercise, Session, SessionEntry } from '../../src/types.js'
import { muscleLevelsV2 } from './levels-v2.js'

export const LEVEL_MUSCLES = ['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Glutes', 'Core'] as const
export type LevelMuscle = (typeof LEVEL_MUSCLES)[number]

export const LEVEL_RULES = {
  // An exercise counts toward its own muscle group in full. 'Full Body' has no
  // row of its own, so it is shared out: a deadlift is mostly legs, back and
  // glutes, with the core bracing.
  fullBody: { Legs: 0.5, Back: 0.5, Glutes: 0.5, Core: 0.25 } as Partial<Record<LevelMuscle, number>>,
  // Muscles a group's exercises also train hard, on top of full credit to the
  // group itself: primary group → { other group: share of each set's credit }.
  // Squats and RDLs are logged as Legs but are among the best glute work there
  // is; without this the Glutes row could never move for most libraries.
  secondary: { Legs: { Glutes: 0.5 } } as Partial<Record<LevelMuscle, Partial<Record<LevelMuscle, number>>>>,

  // ---- effort credit per set, in "effective sets" ----
  // Estimated max (Epley): load × (1 + reps / 30), reps capped so a set of 40
  // does not pose as a heavy single.
  epleyDivisor: 30,
  epleyRepCap: 20,
  // Calisthenics logs added weight, so the body is added on top. A nominal
  // figure is enough: it only has to keep a set of 10 and a set of 5 in sensible
  // proportion; the comparison is always against the same exercise.
  // Any other exercise logged at weight 0 is compared on reps alone, and only
  // with its own earlier weight-0 sets: a forgotten weight must neither look
  // like a feeble set next to weighted history nor make the next weighted
  // session look like a huge PR.
  bodyweight: { lb: 150, kg: 70 },
  // The best you have shown on an exercise within this many days sets the bar a
  // set is measured against (with the best so far in the current session, so
  // a heavier set later never takes back credit already earned). A long layoff
  // lets it relax instead of punishing the comeback forever.
  referenceDays: 120,
  // r = set estimate / reference. Nothing below `zeroAt`, full credit from
  // `fullAt`, a curve (power `exponent`) in between, so warm-ups earn little.
  curve: { zeroAt: 0.5, fullAt: 0.9, exponent: 1.5 },
  // Beating your earlier all-time best: + (estimate / best − 1) × perUnit, at most `max`.
  prBonus: { perUnit: 5, max: 0.5 },
  // Drop sets are taken past failure at a lighter weight: never less than this.
  dropSetMin: 0.5,
  // Interval rounds (planks and the like): activeSec / baseSec, clamped.
  interval: { baseSec: 45, min: 0.4, max: 1.2 },

  // ---- per session, per muscle: diminishing returns on the running total ----
  // The first 8 effective sets count fully, the next 4 at half, the rest at a
  // fifth. Past ~10 hard sets in one go the extra sets are mostly junk volume,
  // and it rewards spreading the work across the week.
  diminishing: [
    { upTo: 8, weight: 1 },
    { upTo: 12, weight: 0.5 },
    { upTo: Infinity, weight: 0.2 },
  ],

  // ---- XP and levels ----
  xpPerSet: 10,
  // Muscle memory: XP regained below your all-time peak counts this much more.
  rebuildMultiplier: 1.5,
  // Level n → n + 1 costs levelBase + levelStep × (n − 1).
  levelBase: 100,
  levelStep: 25,

  // ---- consistency bar, 0 to 1 ----
  // Each set adds credit × barPerSet (before diminishing returns): two hard sets fill it.
  barPerSet: 0.5,
  // Full to empty in this many days: hit every muscle at least once a week.
  barDays: 7,
  // Status by the hours left on the bar.
  freshHours: 5 * 24, // more than this: trained in the last two days, still recovering
  readyHours: 3 * 24, // 3–5 days left: a good time to train it again
  dueHours: 24, // 1–3 days left: due
  alertHours: 48, // the app and the coach call it out from here on

  // ---- decay: the XP cost of an empty bar ----
  // XP lost per day, compounding, by how long the bar has been empty in total
  // since it was last full. One token set does not reset that clock; filling
  // the bar does.
  decay: [
    { untilDay: 7, perDay: 0.005 },
    { untilDay: 14, perDay: 0.01 },
    { untilDay: Infinity, perDay: 0.015 },
  ],
  // XP never drops below this share of the muscle's all-time peak.
  floorOfPeak: 0.5,

  // Shown next to the weekly hard-set count: the common hypertrophy guide.
  weeklyGuide: { min: 10, max: 20 },
}

// at_floor: the bar is empty but XP is already down to its floor, so nothing
// more is being lost. Calm, not urgent: training it rebuilds at the bonus rate.
export type LevelStatus = 'fresh' | 'ready' | 'due' | 'at_risk' | 'decaying' | 'at_floor' | 'untrained'

export interface MuscleLevel {
  muscle: LevelMuscle
  weeklyTarget?: number
  weeklyRemaining?: number
  trainingXP?: number
  progressionXP?: number
  rebuildXP?: number
  milestones?: { exercise: string; at: number; xp: number; improvement: number; context: string }[]
  levelUps?: { level: number; at: number; kind: string }[]
  level: number
  xp: number
  // XP earned inside the current level, and what the whole level costs.
  xpIntoLevel: number
  xpForLevel: number
  progress: number // 0–1 toward the next level
  peakXp: number
  rebuilding: boolean // below peak: the rebuild bonus applies
  bar: number // 0–1
  hoursLeft: number // until the bar is empty (0 when empty or untrained)
  status: LevelStatus
  lastTrainedAt: number | null // epoch ms
  effectiveSets7d: number // after diminishing returns
  sets7d: number // logged sets that touched this muscle
  lossRatePerDay: number // 0–1, while decaying and above the floor
  atFloor: boolean
  xpLostToDecay: number // all-time
  // When XP loss starts (the bar empties): in the future, or when it did start
  // if it is decaying now. Null when untrained.
  decayStartsAt: number | null
  neglectDays: number // days empty since the bar was last full
  // The rate it would lose at the next time the bar is empty, and in XP a day now.
  nextLossRatePerDay: number
  xpLossPerDayIfNeglected: number
}

export interface MuscleLevelsResult {
  version?: 1 | 2
  asOf: number
  muscles: MuscleLevel[]
  attention: MuscleLevel[] // losing XP, or alertHours or less left, most urgent first (never at_floor)
}

const HOUR = 3600 * 1000
const DAY = 24 * HOUR
const PLAUSIBLE = 36 * HOUR

// ---------- small pure pieces (exported for tests) ----------

// Credit for a set at ratio r of the reference.
export function curveCredit(r: number): number {
  const { zeroAt, fullAt, exponent } = LEVEL_RULES.curve
  if (!(r >= zeroAt)) return 0
  if (r >= fullAt) return 1
  return Math.pow((r - zeroAt) / (fullAt - zeroAt), exponent)
}

export function estimatedMax(load: number, reps: number): number {
  return load * (1 + Math.min(reps, LEVEL_RULES.epleyRepCap) / LEVEL_RULES.epleyDivisor)
}

export function prBonus(estimate: number, earlierBest: number): number {
  if (!(earlierBest > 0) || !(estimate > earlierBest)) return 0
  return Math.min(LEVEL_RULES.prBonus.max, (estimate / earlierBest - 1) * LEVEL_RULES.prBonus.perUnit)
}

export function intervalBase(activeSec: number): number {
  const { baseSec, min, max } = LEVEL_RULES.interval
  const v = activeSec / baseSec
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min
}

// Total XP needed to reach `level` from level 1 with 0 XP.
export function xpForLevelStart(level: number): number {
  const n = level - 1
  return LEVEL_RULES.levelBase * n + (LEVEL_RULES.levelStep * n * (n - 1)) / 2
}

export function levelFor(xp: number): { level: number; into: number; cost: number } {
  let level = 1
  let start = 0
  for (;;) {
    const cost = LEVEL_RULES.levelBase + LEVEL_RULES.levelStep * (level - 1)
    if (xp < start + cost) return { level, into: Math.max(0, xp - start), cost }
    start += cost
    level++
  }
}

// Effective sets for `credit` more on top of `before` already done this session.
export function diminished(before: number, credit: number): number {
  let out = 0
  let at = before
  let left = credit
  for (const band of LEVEL_RULES.diminishing) {
    if (left <= 0) break
    if (at >= band.upTo) continue
    const take = Math.min(left, band.upTo - at)
    out += take * band.weight
    at += take
    left -= take
  }
  return out
}

export function decayRate(neglectDays: number): number {
  for (const t of LEVEL_RULES.decay) if (neglectDays < t.untilDay) return t.perDay
  return LEVEL_RULES.decay[LEVEL_RULES.decay.length - 1].perDay
}

// ---------- per-muscle state and its exact evolution over time ----------

export interface MuscleState {
  trained: boolean
  xp: number
  peak: number
  bar: number
  neglectDays: number
  lost: number
  emptySince: number | null
  lastTrainedAt: number | null
}

export const freshState = (): MuscleState => ({
  trained: false,
  xp: 0,
  peak: 0,
  bar: 0,
  neglectDays: 0,
  lost: 0,
  emptySince: null,
  lastTrainedAt: null,
})

// Moves a muscle from `from` to `to` with no training in between: the bar
// drains, and once it is empty XP decays through the tiers. Integrated exactly
// (the moment the bar empties, the tier boundaries), so advancing in one step
// or many gives the same answer.
export function advance(st: MuscleState, from: number, to: number): MuscleState {
  if (!st.trained || !(to > from)) return st
  const s = { ...st }
  let t = from
  const drainMs = LEVEL_RULES.barDays * DAY
  if (s.bar > 0) {
    const emptyAt = t + s.bar * drainMs
    if (to < emptyAt) {
      s.bar -= (to - t) / drainMs
      return s
    }
    s.bar = 0
    s.emptySince = emptyAt
    t = emptyAt
  }
  let days = (to - t) / DAY
  const floor = LEVEL_RULES.floorOfPeak * s.peak
  while (days > 1e-12) {
    const tier = LEVEL_RULES.decay.find(d => s.neglectDays < d.untilDay) ?? LEVEL_RULES.decay[LEVEL_RULES.decay.length - 1]
    const span = Math.min(days, tier.untilDay - s.neglectDays)
    if (s.xp > floor) {
      const next = Math.max(floor, s.xp * Math.pow(1 - tier.perDay, span))
      s.lost += s.xp - next
      s.xp = next
    }
    s.neglectDays += span
    days -= span
  }
  return s
}

// One set's worth of training at time `at`: XP (with the rebuild bonus below the
// peak) and bar.
export function train(st: MuscleState, at: number, effective: number, credit: number): MuscleState {
  // A set that earned nothing (a light warm-up) is not training the muscle.
  if (!(credit > 0) && !(effective > 0)) return st
  const s = { ...st, trained: true, lastTrainedAt: at }
  let gain = effective * LEVEL_RULES.xpPerSet
  if (gain > 0 && s.xp < s.peak) {
    const need = s.peak - s.xp
    const boosted = gain * LEVEL_RULES.rebuildMultiplier
    if (boosted <= need) {
      s.xp += boosted
      gain = 0
    } else {
      s.xp = s.peak
      gain -= need / LEVEL_RULES.rebuildMultiplier
    }
  }
  s.xp += gain
  if (s.xp > s.peak) s.peak = s.xp
  if (credit > 0) {
    s.bar = Math.min(1, s.bar + credit * LEVEL_RULES.barPerSet)
    if (s.bar >= 1 - 1e-9) {
      s.bar = 1
      s.neglectDays = 0
    }
    s.emptySince = null
  }
  return s
}

// ---------- reading the log ----------

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

// Noon on the session's day, at the phone's own UTC offset when it was
// recorded (UTC otherwise), so the phone and the server agree on it.
function noonOf(s: Session): number | null {
  const m = typeof s.date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.date) : null
  if (!m) return null
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], 12) - (finite(s.utcOffsetMin) ? s.utcOffsetMin : 0) * 60000
  return Number.isFinite(t) ? t : null
}

// When a session happened: its start, unless that is implausibly far from the
// day it was logged for (a back-dated entry), then noon on that day.
export function sessionMoment(s: Session): number | null {
  const noon = noonOf(s)
  if (finite(s.startedAt) && (noon === null || Math.abs(s.startedAt - noon) <= PLAUSIBLE)) return s.startedAt
  return noon
}

interface LoggedSet {
  t: number
  order: number
  exerciseId: string
  kind: 'set' | 'drop' | 'round'
  weight: number
  reps: number
  activeSec: number
}

interface SetEvent {
  t: number
  order: number
  muscle: LevelMuscle
  credit: number // before diminishing returns
  effective: number // after
}

export function musclesFor(ex: Pick<Exercise, 'muscleGroup'>): [LevelMuscle, number][] {
  if (ex.muscleGroup === 'Full Body') return Object.entries(LEVEL_RULES.fullBody) as [LevelMuscle, number][]
  if (!(LEVEL_MUSCLES as readonly string[]).includes(ex.muscleGroup)) return []
  const g = ex.muscleGroup as LevelMuscle
  const extra = Object.entries(LEVEL_RULES.secondary[g] ?? {}) as [LevelMuscle, number][]
  return [[g, 1], ...extra.filter(([m]) => m !== g)]
}

function setsOf(s: Session, sessionAt: number, ex: Exercise, en: SessionEntry, now: number, counter: { n: number }): LoggedSet[] {
  const out: LoggedSet[] = []
  const interval = en.goalKind === 'interval'
  const goalSec = ex.goal && ex.goal.kind === 'interval' ? ex.goal.activeSec : undefined
  const activeSec = finite(en.intervalSpec?.activeSec) ? en.intervalSpec!.activeSec : finite(goalSec) ? goalSec : LEVEL_RULES.interval.baseSec
  const row = (weight: unknown, reps: unknown, times: unknown, drop: boolean) => {
    if (!Array.isArray(reps)) return
    const w = finite(weight) && weight > 0 ? weight : 0
    reps.forEach((r, i) => {
      const order = counter.n++
      if (!finite(r) || r <= 0) return
      const st = Array.isArray(times) ? times[i] : null
      const t = finite(st) && st >= sessionAt - 12 * HOUR && st <= sessionAt + PLAUSIBLE ? st : sessionAt
      if (t > now) return
      out.push({ t, order, exerciseId: ex.id, kind: interval ? 'round' : drop ? 'drop' : 'set', weight: w, reps: r, activeSec })
    })
  }
  row(en.weight, en.reps, en.setTimes, false)
  if (Array.isArray(en.drops)) for (const d of en.drops) if (d && typeof d === 'object') row(d.weight, d.reps, d.setTimes, true)
  return out
}

// One per exercise and track (see trackOf): the best per earlier session, for
// the rolling reference, and the all-time best, for the PR bonus.
interface History {
  bests: { t: number; best: number }[]
  allTime: number
}

function windowBest(list: { t: number; best: number }[], since: number): number {
  let b = 0
  for (const x of list) if (x.t >= since && x.best > b) b = x.best
  return b
}

// Every set in the log up to `now`, scored and split by muscle.
export function scoredEvents(data: AppData, now: number): SetEvent[] {
  const exercises = new Map<string, Exercise>()
  for (const e of Array.isArray(data?.exercises) ? data.exercises : []) if (e && typeof e.id === 'string') exercises.set(e.id, e)
  const bw = data?.settings?.unit === 'kg' ? LEVEL_RULES.bodyweight.kg : LEVEL_RULES.bodyweight.lb

  // The same session twice in the array (a sync or import glitch) counts once;
  // the first copy wins. Sessions without an id are all kept.
  const seen = new Set<string>()
  const sessions = (Array.isArray(data?.sessions) ? data.sessions : [])
    .filter(s => s && typeof s === 'object' && Array.isArray(s.entries))
    .filter(s => {
      if (typeof s.id !== 'string' || !s.id) return true
      if (seen.has(s.id)) return false
      seen.add(s.id)
      return true
    })
    .map(s => ({ s, at: sessionMoment(s) }))
    .filter((x): x is { s: Session; at: number } => x.at !== null && x.at <= now)
    .sort((a, b) => a.at - b.at)

  const history = new Map<string, History>()
  const events: SetEvent[] = []
  const counter = { n: 0 }

  for (const { s, at } of sessions) {
    const sets: LoggedSet[] = []
    for (const en of s.entries) {
      const ex = en && exercises.get(en.exerciseId)
      if (!ex || musclesFor(ex).length === 0) continue
      sets.push(...setsOf(s, at, ex, en, now, counter))
    }
    if (sets.length === 0) continue

    const ex = (x: LoggedSet) => exercises.get(x.exerciseId)!
    // Weighted and unweighted work on a loaded exercise are kept apart, and so
    // are interval rounds: each is only ever compared with its own kind.
    const trackOf = (x: LoggedSet) =>
      x.exerciseId + (x.kind === 'round' ? (x.weight > 0 ? '|round-w' : '|round-0') : ex(x).type === 'calisthenics' ? '|bw' : x.weight > 0 ? '|w' : '|0')
    // What a set is measured by: estimated max, or for rounds the weight.
    const scoreOf = (x: LoggedSet) => {
      if (x.kind === 'round') return x.weight
      if (ex(x).type === 'calisthenics') return estimatedMax(bw + x.weight, x.reps)
      return estimatedMax(x.weight > 0 ? x.weight : 1, x.reps)
    }

    const since = at - LEVEL_RULES.referenceDays * DAY
    // The best so far this session, per track, up to and including the set
    // being scored: a heavy top set makes the warm-ups after it count for
    // little, but never takes back what earlier sets already earned.
    const sessionBest = new Map<string, number>()
    const creditOf = (x: LoggedSet): number => {
      const track = trackOf(x)
      const score = scoreOf(x)
      const running = Math.max(sessionBest.get(track) ?? 0, score)
      sessionBest.set(track, running)
      const h = history.get(track)
      const ref = Math.max(h ? windowBest(h.bests, since) : 0, running)
      if (x.kind === 'round') {
        const c = intervalBase(x.activeSec)
        return x.weight > 0 && ref > 0 ? c * curveCredit(score / ref) : c
      }
      let c = ref > 0 ? curveCredit(score / ref) : 0
      c += prBonus(score, h?.allTime ?? 0)
      if (x.kind === 'drop') c = Math.max(c, LEVEL_RULES.dropSetMin)
      return c
    }

    sets.sort((a, b) => a.t - b.t || a.order - b.order)
    const running = new Map<LevelMuscle, number>()
    for (const x of sets) {
      const credit = creditOf(x)
      for (const [muscle, share] of musclesFor(ex(x))) {
        const c = credit * share
        const before = running.get(muscle) ?? 0
        running.set(muscle, before + c)
        events.push({ t: x.t, order: x.order, muscle, credit: c, effective: diminished(before, c) })
      }
    }

    for (const [track, best] of sessionBest) {
      const h = history.get(track) ?? { bests: [], allTime: 0 }
      h.bests.push({ t: at, best })
      h.allTime = Math.max(h.allTime, best)
      history.set(track, h)
    }
  }
  return events.sort((a, b) => a.t - b.t || a.order - b.order)
}

// ---------- the public answer ----------

function statusOf(st: MuscleState, hoursLeft: number, atFloor: boolean): LevelStatus {
  if (!st.trained) return 'untrained'
  if (st.bar <= 0) return atFloor ? 'at_floor' : 'decaying'
  if (hoursLeft > LEVEL_RULES.freshHours) return 'fresh'
  if (hoursLeft >= LEVEL_RULES.readyHours) return 'ready'
  if (hoursLeft >= LEVEL_RULES.dueHours) return 'due'
  return 'at_risk'
}

export function muscleLevels(data: AppData, now: number): MuscleLevelsResult {
  if (data?.settings?.muscleLevelsVersion === 2) return muscleLevelsV2(data, now)
  return muscleLevelsV1(data, now)
}

export function muscleLevelsV1(data: AppData, now: number): MuscleLevelsResult {
  let events: SetEvent[] = []
  try {
    events = scoredEvents(data, now)
  } catch {
    // A malformed log must never take the home screen down: show it as untrained.
    events = []
  }
  const weekAgo = now - 7 * DAY
  const muscles = LEVEL_MUSCLES.map((muscle): MuscleLevel => {
    let st = freshState()
    let t = -Infinity
    let eff7 = 0
    let sets7 = 0
    for (const e of events) {
      if (e.muscle !== muscle) continue
      if (st.trained) st = advance(st, t, e.t)
      st = train(st, e.t, e.effective, e.credit)
      t = e.t
      if (e.t > weekAgo) {
        eff7 += e.effective
        sets7++
      }
    }
    if (st.trained) st = advance(st, t, now)

    const drainHours = LEVEL_RULES.barDays * 24
    const hoursLeft = st.trained ? st.bar * drainHours : 0
    const floor = LEVEL_RULES.floorOfPeak * st.peak
    const atFloor = st.trained && st.peak > 0 && st.xp <= floor + 1e-9
    const status = statusOf(st, hoursLeft, atFloor)
    const { level, into, cost } = levelFor(st.xp)
    const nextRate = decayRate(st.neglectDays)
    return {
      muscle,
      level,
      xp: st.xp,
      xpIntoLevel: into,
      xpForLevel: cost,
      progress: cost > 0 ? into / cost : 0,
      peakXp: st.peak,
      rebuilding: st.xp < st.peak - 1e-6,
      bar: st.bar,
      hoursLeft,
      status,
      lastTrainedAt: st.lastTrainedAt,
      effectiveSets7d: eff7,
      sets7d: sets7,
      lossRatePerDay: status === 'decaying' && !atFloor ? nextRate : 0,
      atFloor,
      xpLostToDecay: st.lost,
      decayStartsAt: !st.trained ? null : st.bar <= 0 ? st.emptySince : now + hoursLeft * HOUR,
      neglectDays: st.neglectDays,
      nextLossRatePerDay: nextRate,
      xpLossPerDayIfNeglected: atFloor ? 0 : Math.min(st.xp - floor, st.xp * nextRate),
    }
  })
  return { asOf: now, muscles, attention: needsAttention(muscles) }
}

function needsAttention(muscles: MuscleLevel[]): MuscleLevel[] {
  const urgency = (m: MuscleLevel) => (m.status === 'decaying' ? -1 - m.neglectDays : m.hoursLeft)
  return muscles
    .filter(m => m.status === 'decaying' || (m.bar > 0 && m.hoursLeft <= LEVEL_RULES.alertHours))
    .sort((a, b) => urgency(a) - urgency(b))
}

// ---------- words, shared by the app and the coach ----------

const pct = (x: number) => `${+(x * 100).toFixed(2)} %`

// How the system works, written from LEVEL_RULES so the text can never
// disagree with the arithmetic.
export function rulesSummary(version: 1 | 2 = 1): string[] {
  if (version === 2) return [
    'Training XP: 10 per estimated productive set before volume discounts; full credit at 85% of recent comparable performance. This is a proxy, not measured effort or RIR.',
    'Direct muscle targeting earns credit; no incidental arm credit from presses or pulls. Selected leg exercises also credit glutes at half weight. Full Body uses the existing intentional split.',
    'Session and rolling seven-day XP discounts: after 8/12 and 12/16 sets respectively, marginal credit is 50% then 20%; use the stricter discount. Weekly volume excludes discounts and milestone bonuses.',
    'Level cost: 200 + 40 × (level − 1). Confirmed performance improvements can earn 20 XP, at most once per muscle per 28 days. No mandatory PR gate.',
    'Two full-credit sets refill seven days of consistency. Weekly volume targets are separate; the countdown is not a recovery measure.',
    'Empty-bar decay: 0.5%, 0.75%, then 1% per day, capped at 10 XP/day, with a 50% peak floor. Rebuilding earns 1.5× training XP until the old peak.',
    'These constants are motivational game calibration, not measurements of muscle growth or loss.',
  ]
  const R = LEVEL_RULES
  const [d1, d2, d3] = R.decay
  const [b1, b2, b3] = R.diminishing
  const setsToFill = 1 / R.barPerSet
  const secondary = Object.entries(R.secondary).flatMap(([g, others]) =>
    Object.entries(others ?? {}).map(([o, share]) => `${g} sets also count ${pct(share as number)} toward ${o}`)
  )
  const fullBody = Object.entries(R.fullBody).map(([g, share]) => `${g} ${pct(share as number)}`).join(', ')
  return [
    `Level grows with hard sets: each set earns up to 1 effective set (${R.xpPerSet} XP), judged against your best on that exercise in the last ${R.referenceDays} days. ` +
      `Sets under ${pct(R.curve.zeroAt)} of that best earn nothing, ${pct(R.curve.fullAt)} and up earn a full set, and beating your all-time best earns up to +${R.prBonus.max}. ` +
      `Drop sets earn at least ${R.dropSetMin}. Weight-0 sets of a loaded exercise are compared only with other weight-0 sets.`,
    `Full Body sets are shared out: ${fullBody}.` + (secondary.length ? ` ${secondary.join('; ')}.` : ''),
    `In one workout the first ${b1.upTo} effective sets per muscle count fully, the next ${b2.upTo - b1.upTo} at ${pct(b2.weight)}, the rest at ${pct(b3.weight)}: spread the work across the week.`,
    `Level ${2} costs ${xpForLevelStart(2)} XP; each level after costs ${R.levelStep} more than the last.`,
    `The bar is consistency: ${setsToFill} hard sets fill it, and it drains to empty in ${R.barDays} days without training.`,
    `Once it is empty the muscle loses XP every day, compounding: ${pct(d1.perDay)} a day for the first ${d1.untilDay} days empty, ${pct(d2.perDay)} up to day ${d2.untilDay}, then ${pct(d3.perDay)}. ` +
      `Any set that earns credit stops the loss (the bar is no longer empty), but the days-empty count behind the rate only resets once the bar is filled completely. ` +
      `XP never falls below ${pct(R.floorOfPeak)} of its peak, and regaining lost XP counts ×${R.rebuildMultiplier} (muscle memory).`,
  ]
}

// "20 h" under two days, "3.5 d" beyond.
export function spanText(hours: number): string {
  if (hours < 48) return `${Math.max(0, Math.round(hours))} h`
  return `${+(hours / 24).toFixed(1)} d`
}

const STATUS_WORDS: Record<LevelStatus, string> = {
  fresh: 'fresh',
  ready: 'ready',
  due: 'due',
  at_risk: 'AT RISK',
  decaying: 'LOSING XP',
  at_floor: 'at its floor (losing nothing)',
  untrained: 'not trained yet',
}

export function attentionLine(m: MuscleLevel): string {
  if (m.status === 'decaying') {
    const since = m.decayStartsAt !== null ? `bar empty for ${spanText(m.neglectDays * 24)} in total` : 'bar empty'
    return m.atFloor
      ? `${m.muscle}: ${since}, holding at the ${pct(LEVEL_RULES.floorOfPeak)} floor (${Math.round(m.xpLostToDecay)} XP lost)`
      : `${m.muscle}: losing ${pct(m.lossRatePerDay)} of its XP a day (${since}, ${Math.round(m.xpLostToDecay)} XP lost so far)`
  }
  return `${m.muscle}: ${spanText(m.hoursLeft)} left before it starts losing XP`
}

export const floorText = () =>
  `At its floor: train to rebuild at ×${LEVEL_RULES.rebuildMultiplier}`

export function levelsMarkdown(data: AppData, now: number): string {
  const r = muscleLevels(data, now)
  const lines: string[] = [r.version === 2 ? '# Muscle levels V2' : '# Muscle levels', '', ...rulesSummary(r.version).map(l => `- ${l}`), '']
  lines.push('| Muscle | Level | XP (into level) | Bar | Time left | Status | Last trained | Hard sets, last 7 d |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const m of r.muscles) {
    const ago = m.lastTrainedAt === null ? '—' : `${spanText((now - m.lastTrainedAt) / HOUR)} ago`
    const left = m.status === 'untrained' ? '—' : m.bar <= 0 ? 'empty' : spanText(m.hoursLeft)
    const xp = `${Math.round(m.xp)} (${Math.round(m.xpIntoLevel)}/${m.xpForLevel})` + (m.rebuilding ? `, peak ${Math.round(m.peakXp)}` : '')
    lines.push(
      `| ${m.muscle} | ${m.level} | ${xp} | ${Math.round(m.bar * 100)} % | ${left} | ${STATUS_WORDS[m.status]} | ${ago} | ${+m.effectiveSets7d.toFixed(1)} (${m.sets7d} logged) |`
    )
  }
  if (r.version === 2) {
    lines.push('', '## Weekly direct volume and progression', '', '| Muscle | Estimated sets / target | Remaining | Training XP | Milestone XP | Rebuild XP | Lost XP |', '|---|---|---|---|---|---|---|')
    for (const m of r.muscles) lines.push(`| ${m.muscle} | ${m.effectiveSets7d.toFixed(1)} / ${m.weeklyTarget} | ${m.weeklyRemaining?.toFixed(1)} | ${Math.round(m.trainingXP ?? 0)} | ${m.progressionXP ?? 0} | ${Math.round(m.rebuildXP ?? 0)} | ${Math.round(m.xpLostToDecay)} |`)
    lines.push('', 'Recent confirmed milestones:')
    for (const m of r.muscles) for (const p of (m.milestones ?? []).filter(p => p.at > now - 28 * DAY)) lines.push(`- ${m.muscle}: ${p.exercise}, +${(p.improvement * 100).toFixed(1)}% comparable performance, +${p.xp} XP (${new Date(p.at).toISOString().slice(0, 10)} UTC)`)
    lines.push('', 'Game priorities are not physiological recovery measurements. Evaluate fatigue and indirect work separately.')
  }
  lines.push('', '## Needs attention', '')
  if (r.attention.length) for (const m of r.attention) lines.push(`- ${attentionLine(m)}`)
  else lines.push(`- Nothing: every trained muscle has more than ${spanText(LEVEL_RULES.alertHours)} left.`)
  const floored = r.muscles.filter(m => m.status === 'at_floor')
  if (floored.length)
    lines.push(
      '',
      `At their floor (${pct(LEVEL_RULES.floorOfPeak)} of peak, losing nothing more): ${floored.map(m => m.muscle).join(', ')}. ` +
        `Not urgent; training them rebuilds lost XP at ×${LEVEL_RULES.rebuildMultiplier}.`
    )
  lines.push('', `**Next workouts:** ${r.version === 2 ? priorityLineV2(r) : priorityLine(r)}`)
  return lines.join('\n')
}

// Whether a muscle can wait is about when it was last trained, not about its
// bar: one hard set fills half the bar, so a muscle trained this morning can
// already read "due". The coach must not programme it again tomorrow.
export const RECOVERY_HOURS = 48

function priorityLine(r: MuscleLevelsResult): string {
  const names = (ms: MuscleLevel[]) => ms.map(m => m.muscle).join(', ')
  const recent = (m: MuscleLevel) => m.lastTrainedAt !== null && r.asOf - m.lastTrainedAt < RECOVERY_HOURS * HOUR
  const low = (m: MuscleLevel) => r.attention.includes(m) || m.status === 'due'
  const urgent = r.attention.filter(m => !recent(m))
  const due = r.muscles.filter(m => m.status === 'due' && !recent(m) && !urgent.includes(m))
  const resting = r.muscles.filter(recent)
  const thin = resting.filter(low)
  const never = r.muscles.filter(m => m.status === 'untrained')
  const parts: string[] = []
  if (urgent.length) parts.push(`prioritise ${names(urgent)} (about to lose, or losing, XP)`)
  if (due.length) parts.push(`${urgent.length ? 'then ' : 'prioritise '}${names(due)} (due)`)
  if (!parts.length) parts.push('nothing is due; train what the program calls for')
  if (resting.length)
    parts.push(
      `trained in the last ${RECOVERY_HOURS} h, so still recovering and can wait: ${names(resting)}` +
        (thin.length ? ` (${names(thin)} got only a little work then: give ${thin.length > 1 ? 'them' : 'it'} more than a token set next time, rather than training again tomorrow)` : '')
    )
  if (never.length) parts.push(`never trained (nothing to lose, but no level either): ${names(never)}`)
  const under = r.muscles.filter(m => m.status !== 'untrained' && m.effectiveSets7d < LEVEL_RULES.weeklyGuide.min)
  if (under.length) parts.push(`below ${LEVEL_RULES.weeklyGuide.min} hard sets this week: ${names(under)}`)
  return parts.join('; ') + '.'
}

function priorityLineV2(r: MuscleLevelsResult): string {
  const names = (ms: MuscleLevel[]) => ms.map(m => m.muscle).join(', ') || 'none'
  const under = r.muscles.filter(m => (m.weeklyRemaining ?? 0) > 0.01)
  const recent = r.muscles.filter(m => m.lastTrainedAt !== null && r.asOf - m.lastTrainedAt < RECOVERY_HOURS * HOUR)
  return `Decay attention: ${names(r.attention)}; below weekly volume target: ${names(under)}; directly trained within 48 hours: ${names(recent)}. These are game signals, not a training prohibition. Coach assesses recovery, indirect work and program separately.`
}
