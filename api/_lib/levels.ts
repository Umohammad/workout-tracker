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
//
// XP comes from two places:
// - training: every hard set, judged against your own recent best on that
//   exercise, with diminishing returns per workout and per week;
// - milestones: a confirmed strength gain on a lift (beaten, then repeated), a
//   small bonus on top, at most one per muscle a month.
import { currentMuscleGroup, type AppData, type Exercise, type Session, type SessionEntry } from '../../src/types.js'

export const LEVEL_MUSCLES = ['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Core'] as const
export type LevelMuscle = (typeof LEVEL_MUSCLES)[number]

interface Band {
  upTo: number
  weight: number
}

export const LEVEL_RULES = {
  // An exercise counts toward its own muscle group in full. 'Full Body' has no
  // row of its own, so it is shared out: a deadlift is mostly a lower-body
  // hinge (Legs includes glutes and hamstrings), with the back holding the bar
  // and the core bracing.
  fullBody: { Legs: 0.75, Back: 0.5, Core: 0.25 } as Partial<Record<LevelMuscle, number>>,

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
  // session look like a huge jump.
  bodyweight: { lb: 150, kg: 70 },
  // The best you have shown on an exercise within this many days sets the bar a
  // set is measured against (with the best so far in the current session, so
  // a heavier set later never takes back credit already earned). A long layoff
  // lets it relax instead of punishing the comeback forever.
  referenceDays: 120,
  // r = set estimate / reference. Nothing below `zeroAt`, full credit from
  // `fullAt` (a few reps short of your best is still a hard set), a curve
  // (power `exponent`) in between, so warm-ups earn little.
  curve: { zeroAt: 0.5, fullAt: 0.85, exponent: 1.5 },
  // Drop sets are taken past failure at a lighter weight: never less than this.
  // A weight change up (or to the same weight) is not a drop: those rows are
  // ordinary sets, milestones included.
  dropSetMin: 0.5,
  // Interval rounds (planks and the like): activeSec / baseSec, clamped.
  interval: { baseSec: 45, min: 0.4, max: 1.2 },

  // ---- diminishing returns, per muscle ----
  // A set's credit counts at the lower of two weights: where it falls in this
  // workout's running total for the muscle, and in the last 7 days' total.
  // Past ~8–12 hard sets in one go, or ~12–16 in a week, extra sets are mostly
  // junk volume; it rewards spreading the work out.
  perSession: [
    { upTo: 8, weight: 1 },
    { upTo: 12, weight: 0.5 },
    { upTo: Infinity, weight: 0.2 },
  ] as Band[],
  perWeek: [
    { upTo: 12, weight: 1 },
    { upTo: 16, weight: 0.5 },
    { upTo: Infinity, weight: 0.2 },
  ] as Band[],
  // Hard sets a week to aim for: enough to keep progressing for most lifters,
  // scaled to the muscle's size. Legs covers quads, hamstrings and glutes.
  weeklyTarget: { Chest: 6, Back: 6, Shoulders: 5, Biceps: 4, Triceps: 4, Legs: 8, Core: 3 } as Record<LevelMuscle, number>,

  // ---- XP and levels ----
  xpPerSet: 10,
  // Muscle memory: training XP regained below your all-time peak counts this much more.
  rebuildMultiplier: 1.5,
  // Level n → n + 1 costs levelBase + levelStep × (n − 1).
  levelBase: 200,
  levelStep: 40,

  // ---- milestones: a confirmed strength gain ----
  // Each workout's first `setsCompared` working sets on a lift (reps in
  // `reps`, estimate with reps capped at `repCap`) are averaged. The first
  // `baselineSessions` such workouts set a baseline; after that, an average
  // at least `minGain` above it is a candidate, and it counts once a later
  // workout within `confirmDays` repeats it (to `confirmTolerance`). The
  // muscle then gets `xp`, if it is at its peak (not rebuilding) and had no
  // milestone in the last `cooldownDays`.
  // Lifts are only compared at a similar point in the workout: by how many
  // sets for the same muscle came before (0–2, 3–5, 6+), known when the sets
  // were timed; untimed history is compared only with itself.
  milestone: {
    xp: 20,
    setsCompared: 2,
    reps: { min: 3, max: 15 },
    repCap: 12,
    baselineSessions: 2,
    minGain: 0.035,
    confirmDays: 56,
    confirmTolerance: 0.98,
    cooldownDays: 28,
    fatigueSetsPerStep: 3,
    fatigueSteps: 3,
  },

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
  // the bar does. Never more than `decayMaxPerDay` XP a day (one hard set), so
  // a high level erodes steadily rather than collapsing.
  decay: [
    { untilDay: 7, perDay: 0.005 },
    { untilDay: 14, perDay: 0.0075 },
    { untilDay: Infinity, perDay: 0.01 },
  ],
  decayMaxPerDay: 10,
  // XP never drops below this share of the muscle's all-time peak.
  floorOfPeak: 0.5,
}

// at_floor: the bar is empty but XP is already down to its floor, so nothing
// more is being lost. Calm, not urgent: training it rebuilds at the bonus rate.
export type LevelStatus = 'fresh' | 'ready' | 'due' | 'at_risk' | 'decaying' | 'at_floor' | 'untrained'

export interface Milestone {
  at: number // epoch ms
  exercise: string
  gain: number // 0.05 = the lift's baseline went up 5 %
  xp: number
}

export interface MuscleLevel {
  muscle: LevelMuscle
  level: number
  xp: number
  // XP earned inside the current level, and what the whole level costs.
  xpIntoLevel: number
  xpForLevel: number
  progress: number // 0–1 toward the next level
  peakXp: number
  rebuilding: boolean // below peak: the rebuild bonus applies
  // Where the XP came from, all-time and before decay: sets, the rebuild bonus
  // on them, and milestones.
  xpFromTraining: number
  xpFromRebuild: number
  xpFromMilestones: number
  bar: number // 0–1
  hoursLeft: number // until the bar is empty (0 when empty or untrained)
  status: LevelStatus
  lastTrainedAt: number | null // epoch ms
  effectiveSets7d: number // after diminishing returns
  sets7d: number // logged sets that touched this muscle
  weeklyTarget: number // hard sets a week to aim for
  weeklyRemaining: number // to reach it, counting the last 7 days
  lossRatePerDay: number // share of XP lost a day, while decaying and above the floor
  atFloor: boolean
  xpLostToDecay: number // all-time
  // When XP loss starts (the bar empties): in the future, or when it did start
  // if it is decaying now. Null when untrained.
  decayStartsAt: number | null
  neglectDays: number // days empty since the bar was last full
  // What it loses a day the next time the bar is empty (or now, if it is): as
  // a share of XP, and in XP.
  nextLossRatePerDay: number
  xpLossPerDayIfNeglected: number
  milestones: Milestone[] // most recent first, at most RECENT_MILESTONES
  milestoneCount: number // all-time
}

export interface MuscleLevelsResult {
  asOf: number
  muscles: MuscleLevel[]
  attention: MuscleLevel[] // losing XP, or alertHours or less left, most urgent first (never at_floor)
}

export const RECENT_MILESTONES = 5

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

export function estimatedMax(load: number, reps: number, repCap = LEVEL_RULES.epleyRepCap): number {
  return load * (1 + Math.min(reps, repCap) / LEVEL_RULES.epleyDivisor)
}

export function intervalBase(activeSec: number): number {
  const { baseSec, min, max } = LEVEL_RULES.interval
  const v = activeSec / baseSec
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min
}

export const levelCost = (level: number) => LEVEL_RULES.levelBase + LEVEL_RULES.levelStep * (level - 1)

// Total XP needed to reach `level` from level 1 with 0 XP.
export function xpForLevelStart(level: number): number {
  const n = level - 1
  return LEVEL_RULES.levelBase * n + (LEVEL_RULES.levelStep * n * (n - 1)) / 2
}

export function levelFor(xp: number): { level: number; into: number; cost: number } {
  // NaN or Infinity would never leave the loop.
  if (!Number.isFinite(xp) || xp < 0) xp = 0
  let level = 1
  let start = 0
  for (;;) {
    const cost = levelCost(level)
    if (xp < start + cost) return { level, into: Math.max(0, xp - start), cost }
    start += cost
    level++
  }
}

// Effective sets for `credit` more, on top of `session` already done for the
// muscle this workout and `week` in the last 7 days: each slice counts at the
// lower of the two band weights it falls in.
export function diminished(session: number, week: number, credit: number): number {
  const { perSession, perWeek } = LEVEL_RULES
  let out = 0
  let left = credit
  while (left > 1e-12) {
    const s = perSession.find(b => session < b.upTo)!
    const w = perWeek.find(b => week < b.upTo)!
    const take = Math.min(left, s.upTo - session, w.upTo - week)
    out += take * Math.min(s.weight, w.weight)
    session += take
    week += take
    left -= take
  }
  return out
}

export function decayRate(neglectDays: number): number {
  for (const t of LEVEL_RULES.decay) if (neglectDays < t.untilDay) return t.perDay
  return LEVEL_RULES.decay[LEVEL_RULES.decay.length - 1].perDay
}

// The continuous rate equal to losing `perDay` a day, compounding.
const continuous = (perDay: number) => -Math.log1p(-perDay)

// What a day of decay costs at `xp`, for the words: the tier's rate, the cap,
// or what is left above the floor, whichever is least.
export function dailyLoss(xp: number, floor: number, neglectDays: number): number {
  if (!(xp > floor)) return 0
  return Math.min(xp - floor, LEVEL_RULES.decayMaxPerDay, decayRate(neglectDays) * xp)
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
  fromTraining: number
  fromRebuild: number
  fromMilestones: number
  milestones: Milestone[] // oldest first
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
  fromTraining: 0,
  fromRebuild: 0,
  fromMilestones: 0,
  milestones: [],
})

// XP after `days` of decay in one tier. The loss per day is k·xp (compounding
// `perDay`), but never more than decayMaxPerDay, and XP stops at the floor:
// a straight line down to the knee where k·xp equals the cap, then an
// exponential.
function decayed(xp: number, floor: number, perDay: number, days: number): number {
  if (!(xp > floor)) return xp
  const k = continuous(perDay)
  const cap = LEVEL_RULES.decayMaxPerDay
  const knee = Math.max(floor, cap / k)
  let x = xp
  let left = days
  if (x > knee) {
    const dt = Math.min(left, (x - knee) / cap)
    x -= cap * dt
    left -= dt
  }
  if (left > 0 && x > floor) x = Math.max(floor, x * Math.exp(-k * left))
  return x
}

// Moves a muscle from `from` to `to` with no training in between: the bar
// drains, and once it is empty XP decays through the tiers. Integrated exactly
// (the moment the bar empties, the tier boundaries, the cap), so advancing in
// one step or many gives the same answer.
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
    const next = decayed(s.xp, floor, tier.perDay, span)
    s.lost += s.xp - next
    s.xp = next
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
  const base = effective * LEVEL_RULES.xpPerSet
  // Below the peak each XP counts ×rebuildMultiplier, until back at the peak.
  const rebuilt = s.xp < s.peak ? Math.min(base, (s.peak - s.xp) / LEVEL_RULES.rebuildMultiplier) : 0
  const bonus = rebuilt * (LEVEL_RULES.rebuildMultiplier - 1)
  s.xp += base + bonus
  s.fromTraining += base
  s.fromRebuild += bonus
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

// A confirmed strength gain: the bonus, if the muscle is at its peak (XP lost
// to a layoff is rebuilt by training, not by milestones) and had none within
// the cooldown.
export function milestone(st: MuscleState, at: number, exercise: string, gain: number): MuscleState {
  const R = LEVEL_RULES.milestone
  if (!st.trained || st.xp < st.peak - 1e-9) return st
  const last = st.milestones[st.milestones.length - 1]
  if (last && at - last.at < R.cooldownDays * DAY) return st
  const s = { ...st, milestones: [...st.milestones, { at, exercise, gain, xp: R.xp }] }
  s.xp += R.xp
  s.fromMilestones += R.xp
  s.peak = Math.max(s.peak, s.xp)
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
  timed: boolean // t is the set's own logged time, not the session's
  order: number
  exerciseId: string
  kind: 'set' | 'drop' | 'round'
  weight: number
  reps: number
  activeSec: number
}

export type LevelEvent =
  | { kind: 'set'; t: number; order: number; muscle: LevelMuscle; credit: number; effective: number }
  | { kind: 'milestone'; t: number; order: number; muscle: LevelMuscle; exercise: string; gain: number }

// The muscles an exercise trains, with the share of each set's credit.
export function musclesFor(ex: Pick<Exercise, 'muscleGroup'>): [LevelMuscle, number][] {
  const g: string = currentMuscleGroup(ex.muscleGroup)
  if (g === 'Full Body') return Object.entries(LEVEL_RULES.fullBody) as [LevelMuscle, number][]
  return isLevelMuscle(g) ? [[g, 1]] : []
}

const isLevelMuscle = (g: unknown): g is LevelMuscle => (LEVEL_MUSCLES as readonly unknown[]).includes(g)

function setsOf(sessionAt: number, ex: Exercise, en: SessionEntry, now: number, counter: { n: number }): LoggedSet[] {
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
      const timed = finite(st) && st >= sessionAt - 12 * HOUR && st <= sessionAt + PLAUSIBLE
      const t = timed ? st : sessionAt
      if (t > now) return
      out.push({ t, timed, order, exerciseId: ex.id, kind: interval ? 'round' : drop ? 'drop' : 'set', weight: w, reps: r, activeSec })
    })
  }
  row(en.weight, en.reps, en.setTimes, false)
  // `drops` holds every weight change after the main sets. Only one lighter
  // than the row before it is a drop set; heavier or equal is more sets
  // (weightDir in src/sessions.ts makes the same call for the screen).
  let prev = finite(en.weight) && en.weight > 0 ? en.weight : 0
  if (Array.isArray(en.drops))
    for (const d of en.drops) {
      if (!d || typeof d !== 'object') continue
      const w = finite(d.weight) && d.weight > 0 ? d.weight : 0
      row(d.weight, d.reps, d.setTimes, w < prev)
      prev = w
    }
  return out
}

// Per exercise and track (see trackOf): the best per earlier session, for the
// rolling reference, and the strength line per point in the workout, for
// milestones.
interface TrackHistory {
  bests: { t: number; best: number }[]
  strength: Map<string, StrengthLine>
}

interface StrengthLine {
  sessions: number
  baseline: number
  pending: { value: number; at: number } | null
}

function windowBest(list: { t: number; best: number }[], since: number): number {
  let b = 0
  for (const x of list) if (x.t >= since && x.best > b) b = x.best
  return b
}

// Credit for one muscle in the 7 days up to a moment. Sets arrive almost in
// time order (sessions by start, sets in order within one), but a session left
// open can log sets after the next one starts, so the total is summed over the
// window rather than kept running. Sets far older than anything still to come
// are dropped.
const WEEK = 7 * DAY
const LATE = 2 * DAY // a set can be logged up to 36 h after its session started
class WeekWindow {
  private items: { t: number; credit: number }[] = []
  private latest = -Infinity
  before(t: number): number {
    if (t > this.latest) {
      this.latest = t
      let drop = 0
      while (drop < this.items.length && this.items[drop].t <= t - WEEK - LATE) drop++
      if (drop) this.items.splice(0, drop)
    }
    let sum = 0
    for (const x of this.items) if (x.t > t - WEEK && x.t <= t) sum += x.credit
    return sum
  }
  add(t: number, credit: number) {
    this.items.push({ t, credit })
  }
}

// A lift's strength line moves on one workout's average of its first working
// sets. Returns the gain when this workout confirms a new level, else null.
function strengthStep(line: StrengthLine, value: number, at: number): number | null {
  const R = LEVEL_RULES.milestone
  const window = R.confirmDays * DAY
  let gain: number | null = null
  if (line.sessions < R.baselineSessions) {
    line.baseline = Math.max(line.baseline, value)
    line.pending = null
  } else if (value >= line.baseline * (1 + R.minGain)) {
    const p = line.pending
    if (p && at > p.at && at - p.at <= window && value >= p.value * R.confirmTolerance) {
      const before = line.baseline
      line.baseline = Math.max(before, Math.min(value, p.value))
      line.pending = null
      gain = line.baseline / before - 1
    } else {
      line.pending = { value, at }
    }
  } else if (line.pending && at - line.pending.at > window) {
    line.pending = null
  }
  line.sessions++
  return gain
}

// Every set in the log up to `now`, scored and split by muscle, plus the
// milestones the log has earned, in time order.
export function scoredEvents(data: AppData, now: number): LevelEvent[] {
  const exercises = new Map<string, Exercise>()
  for (const e of Array.isArray(data?.exercises) ? data.exercises : []) if (e && typeof e.id === 'string') exercises.set(e.id, e)
  const bw = data?.settings?.unit === 'kg' ? LEVEL_RULES.bodyweight.kg : LEVEL_RULES.bodyweight.lb
  const M = LEVEL_RULES.milestone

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

  const history = new Map<string, TrackHistory>()
  const weeks = new Map<LevelMuscle, WeekWindow>(LEVEL_MUSCLES.map(m => [m, new WeekWindow()]))
  const events: LevelEvent[] = []
  const counter = { n: 0 }

  for (const { s, at } of sessions) {
    const sets: LoggedSet[] = []
    for (const en of s.entries) {
      const ex = en && exercises.get(en.exerciseId)
      if (!ex || musclesFor(ex).length === 0) continue
      sets.push(...setsOf(at, ex, en, now, counter))
    }
    if (sets.length === 0) continue

    const ex = (x: LoggedSet) => exercises.get(x.exerciseId)!
    const calisthenics = (x: LoggedSet) => ex(x).type === 'calisthenics'
    // Weighted and unweighted work on a loaded exercise are kept apart, and so
    // are interval rounds: each is only ever compared with its own kind.
    const trackOf = (x: LoggedSet) =>
      x.exerciseId + (x.kind === 'round' ? (x.weight > 0 ? '|round-w' : '|round-0') : calisthenics(x) ? '|bw' : x.weight > 0 ? '|w' : '|0')
    const loadOf = (x: LoggedSet) => (calisthenics(x) ? bw + x.weight : x.weight > 0 ? x.weight : 1)
    // What a set is measured by: estimated max, or for rounds the weight.
    const scoreOf = (x: LoggedSet) => (x.kind === 'round' ? x.weight : estimatedMax(loadOf(x), x.reps))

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
      const ref = Math.max(windowBest(history.get(track)?.bests ?? [], since), running)
      if (x.kind === 'round') {
        const c = intervalBase(x.activeSec)
        return x.weight > 0 && ref > 0 ? c * curveCredit(score / ref) : c
      }
      const c = ref > 0 ? curveCredit(score / ref) : 0
      return x.kind === 'drop' ? Math.max(c, LEVEL_RULES.dropSetMin) : c
    }

    // Milestone candidates: each track's first working sets this workout, and
    // where in the workout they came (sets for the same muscle before them).
    const firstSets = new Map<string, { values: number[]; context: string; muscle: LevelMuscle; name: string }>()
    const setsBefore = new Map<LevelMuscle, number>()

    sets.sort((a, b) => a.t - b.t || a.order - b.order)
    const running = new Map<LevelMuscle, number>()
    for (const x of sets) {
      const credit = creditOf(x)
      const e = ex(x)
      const shares = musclesFor(e)
      // A milestone goes to the muscle with the largest share (Legs, for Full Body).
      const primary = shares.reduce((a, b) => (b[1] > a[1] ? b : a))[0]
      // Working sets: real load, a normal rep range, and a full set's credit, so
      // warm-ups below the reference are left out.
      const working = x.kind === 'set' && (x.weight > 0 || calisthenics(x)) && x.reps >= M.reps.min && x.reps <= M.reps.max && credit >= 1
      if (working) {
        const track = trackOf(x)
        let c = firstSets.get(track)
        if (!c) {
          const before = setsBefore.get(primary) ?? 0
          const context = x.timed ? String(Math.min(M.fatigueSteps - 1, Math.floor(before / M.fatigueSetsPerStep))) : 'untimed'
          c = { values: [], context, muscle: primary, name: e.name }
          firstSets.set(track, c)
        }
        if (c.values.length < M.setsCompared) c.values.push(estimatedMax(loadOf(x), x.reps, M.repCap))
      }
      for (const [muscle] of shares) setsBefore.set(muscle, (setsBefore.get(muscle) ?? 0) + 1)

      for (const [muscle, share] of shares) {
        const c = credit * share
        const before = running.get(muscle) ?? 0
        running.set(muscle, before + c)
        const week = weeks.get(muscle)!
        const effective = diminished(before, week.before(x.t), c)
        week.add(x.t, c)
        events.push({ kind: 'set', t: x.t, order: x.order, muscle, credit: c, effective })
      }
    }

    const lastT = sets[sets.length - 1].t
    for (const [track, best] of sessionBest) {
      const h = history.get(track) ?? { bests: [], strength: new Map<string, StrengthLine>() }
      h.bests = h.bests.filter(b => b.t >= since)
      h.bests.push({ t: at, best })
      history.set(track, h)
      // Only a finished workout with enough working sets moves the strength line.
      const c = firstSets.get(track)
      if (!s.finished || !c || c.values.length < M.setsCompared) continue
      const line = h.strength.get(c.context) ?? { sessions: 0, baseline: 0, pending: null }
      h.strength.set(c.context, line)
      const gain = strengthStep(line, c.values.reduce((a, b) => a + b, 0) / c.values.length, at)
      if (gain !== null) events.push({ kind: 'milestone', t: lastT, order: counter.n++, muscle: c.muscle, exercise: c.name, gain })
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
  let events: LevelEvent[] = []
  try {
    events = scoredEvents(data, now)
  } catch {
    // A malformed log must never take the home screen down: show it as untrained.
    events = []
  }
  const byMuscle = new Map<LevelMuscle, LevelEvent[]>(LEVEL_MUSCLES.map(m => [m, []]))
  for (const e of events) byMuscle.get(e.muscle)!.push(e)
  const weekAgo = now - 7 * DAY

  const muscles = LEVEL_MUSCLES.map((muscle): MuscleLevel => {
    let st = freshState()
    let t = -Infinity
    let eff7 = 0
    let sets7 = 0
    for (const e of byMuscle.get(muscle)!) {
      if (st.trained) st = advance(st, t, e.t)
      t = Math.max(t, e.t)
      if (e.kind === 'milestone') {
        st = milestone(st, e.t, e.exercise, e.gain)
        continue
      }
      st = train(st, e.t, e.effective, e.credit)
      if (e.t > weekAgo) {
        eff7 += e.effective
        sets7++
      }
    }
    if (st.trained) st = advance(st, t, now)

    const hoursLeft = st.trained ? st.bar * LEVEL_RULES.barDays * 24 : 0
    const floor = LEVEL_RULES.floorOfPeak * st.peak
    const atFloor = st.trained && st.peak > 0 && st.xp <= floor + 1e-9
    const status = statusOf(st, hoursLeft, atFloor)
    const { level, into, cost } = levelFor(st.xp)
    const loss = dailyLoss(st.xp, floor, st.neglectDays)
    const target = LEVEL_RULES.weeklyTarget[muscle]
    return {
      muscle,
      level,
      xp: st.xp,
      xpIntoLevel: into,
      xpForLevel: cost,
      progress: cost > 0 ? into / cost : 0,
      peakXp: st.peak,
      rebuilding: st.xp < st.peak - 1e-6,
      xpFromTraining: st.fromTraining,
      xpFromRebuild: st.fromRebuild,
      xpFromMilestones: st.fromMilestones,
      bar: st.bar,
      hoursLeft,
      status,
      lastTrainedAt: st.lastTrainedAt,
      effectiveSets7d: eff7,
      sets7d: sets7,
      weeklyTarget: target,
      weeklyRemaining: Math.max(0, target - eff7),
      lossRatePerDay: status === 'decaying' && st.xp > 0 ? loss / st.xp : 0,
      atFloor,
      xpLostToDecay: st.lost,
      decayStartsAt: !st.trained ? null : st.bar <= 0 ? st.emptySince : now + hoursLeft * HOUR,
      neglectDays: st.neglectDays,
      nextLossRatePerDay: st.xp > 0 ? loss / st.xp : 0,
      xpLossPerDayIfNeglected: loss,
      milestones: st.milestones.slice(-RECENT_MILESTONES).reverse(),
      milestoneCount: st.milestones.length,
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
const bandText = (bands: Band[]) =>
  `the first ${bands[0].upTo} count fully, the next ${bands[1].upTo - bands[0].upTo} at ${pct(bands[1].weight)}, the rest at ${pct(bands[2].weight)}`

// How the system works, written from LEVEL_RULES so the text can never
// disagree with the arithmetic.
export function rulesSummary(): string[] {
  const R = LEVEL_RULES
  const M = R.milestone
  const [d1, d2, d3] = R.decay
  const fullBody = Object.entries(R.fullBody).map(([g, share]) => `${g} ${pct(share as number)}`).join(', ')
  const targets = LEVEL_MUSCLES.map(m => `${m} ${R.weeklyTarget[m]}`).join(', ')
  return [
    `Level grows with hard sets: each set earns up to 1 effective set (${R.xpPerSet} XP), judged against your best on that exercise in the last ${R.referenceDays} days. ` +
      `Sets under ${pct(R.curve.zeroAt)} of that best earn nothing, ${pct(R.curve.fullAt)} and up earn a full set. ` +
      `Drop sets (a weight change to a lighter weight) earn at least ${R.dropSetMin}; sets after a change to a heavier or the same weight count as ordinary sets, strength milestones included. Weight-0 sets of a loaded exercise are compared only with other weight-0 sets.`,
    `Glute work counts as Legs. Full Body sets are shared out: ${fullBody}.`,
    `Diminishing returns per muscle, in effective sets: in one workout ${bandText(R.perSession)}; over any 7 days ${bandText(R.perWeek)}. ` +
      `A set counts at the lower of the two. Weekly targets: ${targets}.`,
    `Milestones: when the average of your first ${M.setsCompared} full working sets on a lift beats its baseline by ${pct(M.minGain)} or more, and a later workout within ${M.confirmDays} days ` +
      `also beats it by that much (and comes within ${pct(1 - M.confirmTolerance)} of the first), the muscle gets +${M.xp} XP and the lift a new baseline ` +
      `(at most one payout per muscle every ${M.cooldownDays} days, and none while rebuilding lost XP).`,
    `Level 2 costs ${xpForLevelStart(2)} XP; each level after costs ${R.levelStep} more than the last.`,
    `The bar is consistency: ${1 / R.barPerSet} hard sets fill it, and it drains to empty in ${R.barDays} days without training.`,
    `Once it is empty the muscle loses XP every day, compounding: ${pct(d1.perDay)} a day for the first ${d1.untilDay} days empty, ${pct(d2.perDay)} up to day ${d2.untilDay}, then ${pct(d3.perDay)}, ` +
      `but never more than ${R.decayMaxPerDay} XP a day. ` +
      `Any set that earns credit stops the loss (the bar is no longer empty), but the days-empty count behind the rate only resets once the bar is filled completely. ` +
      `XP never falls below ${pct(R.floorOfPeak)} of its peak, and training XP regained below the peak counts ×${R.rebuildMultiplier} (muscle memory).`,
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

// "about 4 XP", "under 1 XP"
export const xpAmount = (x: number) => (x < 1 ? 'under 1 XP' : `about ${Math.round(x)} XP`)

export function attentionLine(m: MuscleLevel): string {
  if (m.status === 'decaying') {
    const since = m.decayStartsAt !== null ? `bar empty for ${spanText(m.neglectDays * 24)} in total` : 'bar empty'
    return `${m.muscle}: losing ${xpAmount(m.xpLossPerDayIfNeglected)} a day (${pct(m.lossRatePerDay)}; ${since}, ${Math.round(m.xpLostToDecay)} XP lost so far)`
  }
  return `${m.muscle}: ${spanText(m.hoursLeft)} left before it starts losing XP`
}

export const floorText = () => `At its floor: train to rebuild at ×${LEVEL_RULES.rebuildMultiplier}`

const dateText = (t: number) => new Date(t).toISOString().slice(0, 10)

export function levelsMarkdown(data: AppData, now: number): string {
  const r = muscleLevels(data, now)
  const lines: string[] = ['# Muscle levels', '', ...rulesSummary().map(l => `- ${l}`), '']
  lines.push('| Muscle | Level | XP (into level) | Bar | Time left | Status | Last trained | Hard sets, last 7 d / target | Milestones |')
  lines.push('|---|---|---|---|---|---|---|---|---|')
  for (const m of r.muscles) {
    const ago = m.lastTrainedAt === null ? '—' : `${spanText((now - m.lastTrainedAt) / HOUR)} ago`
    const left = m.status === 'untrained' ? '—' : m.bar <= 0 ? 'empty' : spanText(m.hoursLeft)
    const xp = `${Math.round(m.xp)} (${Math.round(m.xpIntoLevel)}/${m.xpForLevel})` + (m.rebuilding ? `, peak ${Math.round(m.peakXp)}` : '')
    lines.push(
      `| ${m.muscle} | ${m.level} | ${xp} | ${Math.round(m.bar * 100)} % | ${left} | ${STATUS_WORDS[m.status]} | ${ago} | ` +
        `${+m.effectiveSets7d.toFixed(1)} / ${m.weeklyTarget} (${m.sets7d} logged) | ${m.milestoneCount} |`
    )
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
  const recent = r.muscles
    .flatMap(m => m.milestones.map(x => ({ m: m.muscle, x })))
    .filter(({ x }) => now - x.at <= 90 * DAY)
    .sort((a, b) => b.x.at - a.x.at)
  if (recent.length) {
    lines.push('', '## Milestones, last 90 days', '')
    for (const { m, x } of recent) lines.push(`- ${dateText(x.at)}: ${x.exercise} (${m}), strength up ${pct(x.gain)}, +${x.xp} XP`)
  }
  lines.push('', `**Next workouts:** ${priorityLine(r)}`)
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
  const short = r.muscles.filter(m => m.status !== 'untrained' && m.weeklyRemaining > 0)
  if (short.length)
    parts.push(`short of the weekly target over the last 7 days: ${short.map(m => `${m.muscle} (${+m.effectiveSets7d.toFixed(1)} of ${m.weeklyTarget})`).join(', ')}`)
  return parts.join('; ') + '.'
}
