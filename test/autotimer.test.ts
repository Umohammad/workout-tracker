import { describe, expect, it } from 'vitest'
import {
  AutoRun,
  STALL_MS,
  autoState,
  completedBy,
  cueDue,
  cueSchedule,
  decideTick,
  fillNextRound,
  isStalled,
  makeRun,
  roundsToRun,
  runEnd,
  runLengthMs,
  workEnd,
  workStart,
} from '../src/autotimer'

const T = 1_700_000_000_000
const s = (sec: number) => T + sec * 1000
// Around the worlds: 3 × 60 s on / 60 s off, after a 5 s get-ready.
const atw: AutoRun = makeRun({ activeSec: 60, restSec: 60 }, 3, T)

describe('run length', () => {
  it('is ready + rounds × work + (rounds − 1) × rest: no rest after the last round', () => {
    expect(runLengthMs(atw)).toBe((5 + 3 * 60 + 2 * 60) * 1000)
    expect(runEnd(atw)).toBe(s(305))
  })
  it('with zero rest is ready + rounds × work', () => {
    expect(runLengthMs(makeRun({ activeSec: 30, restSec: 0 }, 4, T))).toBe((5 + 120) * 1000)
  })
  it('for a single round has no rest at all', () => {
    expect(runLengthMs(makeRun({ activeSec: 45, restSec: 90 }, 1, T))).toBe(50_000)
  })
  it('clamps a spec that could never move forward', () => {
    const r = makeRun({ activeSec: 0, restSec: -5 }, 0, T)
    expect(r).toMatchObject({ workSec: 1, restSec: 0, rounds: 1, readySec: 5 })
  })
})

describe('phase boundaries', () => {
  it('counts down GET READY for 5 s, with round 1 up next', () => {
    expect(autoState(atw, s(0))).toEqual({ phase: 'ready', round: 1, msLeft: 5000, phaseMs: 5000, completed: 0 })
    expect(autoState(atw, s(4.999)).phase).toBe('ready')
  })
  it('starts work exactly at 5 s and rest exactly when work ends', () => {
    expect(autoState(atw, s(5))).toEqual({ phase: 'work', round: 1, msLeft: 60_000, phaseMs: 60_000, completed: 0 })
    expect(autoState(atw, s(64.999)).phase).toBe('work')
    // During rest the round shown is the one coming up.
    expect(autoState(atw, s(65))).toEqual({ phase: 'rest', round: 2, msLeft: 60_000, phaseMs: 60_000, completed: 1 })
    expect(autoState(atw, s(125))).toMatchObject({ phase: 'work', round: 2, completed: 1 })
    expect(autoState(atw, s(185))).toMatchObject({ phase: 'rest', round: 3, completed: 2 })
    expect(autoState(atw, s(245))).toMatchObject({ phase: 'work', round: 3, completed: 2 })
  })
  it('is done when the last work interval ends, with no rest after it', () => {
    expect(autoState(atw, s(304.999))).toMatchObject({ phase: 'work', round: 3 })
    expect(autoState(atw, s(305))).toMatchObject({ phase: 'done', completed: 3, msLeft: 0 })
    expect(autoState(atw, s(10_000))).toMatchObject({ phase: 'done', completed: 3 })
  })
  it('goes straight from work to work when rest is zero', () => {
    const r = makeRun({ activeSec: 20, restSec: 0 }, 3, T)
    expect(autoState(r, s(25))).toMatchObject({ phase: 'work', round: 2, msLeft: 20_000, completed: 1 })
    expect(autoState(r, s(64.5))).toMatchObject({ phase: 'work', round: 3, completed: 2 })
    expect(autoState(r, s(65))).toMatchObject({ phase: 'done', completed: 3 })
  })
  it('runs a single round as ready, work, done', () => {
    const r = makeRun({ activeSec: 30, restSec: 30 }, 1, T)
    expect(autoState(r, s(2)).phase).toBe('ready')
    expect(autoState(r, s(20))).toMatchObject({ phase: 'work', round: 1 })
    expect(autoState(r, s(35))).toMatchObject({ phase: 'done', completed: 1 })
  })
})

describe('completed rounds and their times', () => {
  it('counts work intervals ended by any time', () => {
    const cases: [number, number][] = [
      [0, 0], [5, 0], [64.9, 0], [65, 1], [100, 1], [124.9, 1], [125, 1],
      [184.9, 1], [185, 2], [244, 2], [304.9, 2], [305, 3], [99_999, 3],
    ]
    for (const [sec, n] of cases) expect([sec, completedBy(atw, s(sec))]).toEqual([sec, n])
  })
  it('gives each round the scheduled end of its work, not the tick that noticed', () => {
    expect([0, 1, 2].map(k => workEnd(atw, k))).toEqual([s(65), s(185), s(305)])
    expect([0, 1, 2].map(k => workStart(atw, k))).toEqual([s(5), s(125), s(245)])
  })
})

describe('cues', () => {
  it('ticks the last 3 s of every phase, says go / rest at the changes and finishes once', () => {
    const r = makeRun({ activeSec: 10, restSec: 6 }, 2, T)
    // ready 0–5, work 5–15, rest 15–21, work 21–31 (end)
    expect(cueSchedule(r).map(c => [(c.at - T) / 1000, c.cue])).toEqual([
      [2, 'tick'], [3, 'tick'], [4, 'tick'], [5, 'go'],
      [12, 'tick'], [13, 'tick'], [14, 'tick'], [15, 'rest'],
      [18, 'tick'], [19, 'tick'], [20, 'tick'], [21, 'go'],
      [28, 'tick'], [29, 'tick'], [30, 'tick'], [31, 'finish'],
    ])
  })
  it('says go (not rest) between rounds when there is no rest', () => {
    const r = makeRun({ activeSec: 10, restSec: 0 }, 2, T)
    const at15 = cueSchedule(r).filter(c => c.at === s(15))
    expect(at15).toEqual([{ at: s(15), cue: 'go' }])
  })
  it('never ticks before a short phase began', () => {
    const r = makeRun({ activeSec: 10, restSec: 2 }, 2, T)
    // rest runs 15–17: only the 1 s tick at 16 fits inside it
    const inRest = cueSchedule(r).filter(c => c.at > s(15) && c.at < s(17))
    expect(inRest).toEqual([{ at: s(16), cue: 'tick' }])
  })
  it('plays the cue due in a tick window, and skips one the tick reached too late', () => {
    expect(cueDue(atw, s(4.9), s(5.1))).toBe('go')
    expect(cueDue(atw, s(5.1), s(5.3))).toBeNull()
    expect(cueDue(atw, s(64.9), s(65.05))).toBe('rest')
    // A 6 s catch-up only plays the latest cue, and only if it is fresh.
    expect(cueDue(atw, s(0), s(5.5))).toBe('go')
    expect(cueDue(atw, s(0), s(7))).toBeNull()
  })
})

describe('heartbeat (frozen page) rule', () => {
  it('a gap of 20 s or less is just caught up by the clock', () => {
    expect(isStalled(s(60), s(60) + STALL_MS)).toBe(false)
    // Round 1 ended at 65 s inside the gap: it is logged with its scheduled time.
    expect(decideTick(atw, s(60), s(80))).toEqual({ kind: 'running', completed: 1 })
  })
  it('a gap over 20 s ends the run as of the last heartbeat', () => {
    expect(isStalled(s(60), s(60) + STALL_MS + 1)).toBe(true)
    // Round 1 ended at 65 s, after the last heartbeat at 60 s: not logged.
    expect(decideTick(atw, s(60), s(200))).toEqual({ kind: 'stalled', completed: 0, asOf: s(60) })
    // Rounds that ended before the last heartbeat still count.
    expect(decideTick(atw, s(190), s(400))).toEqual({ kind: 'stalled', completed: 2, asOf: s(190) })
  })
  it('a stall wins over a run that would have finished in the gap', () => {
    expect(decideTick(atw, s(290), s(320)).kind).toBe('stalled')
  })
  it('a run reaching its end on time is done with every round', () => {
    expect(decideTick(atw, s(304.8), s(305))).toEqual({ kind: 'done', completed: 3 })
  })
})

describe('how many rounds a run does', () => {
  it('is the empty circles left, else a fresh block of the planned rounds', () => {
    expect(roundsToRun([null, null, null], 3)).toBe(3)
    expect(roundsToRun([1, null, null], 3)).toBe(2)
    expect(roundsToRun([null, 1, null, 1], 3)).toBe(2)
    expect(roundsToRun([1, 1, 1], 3)).toBe(3)
    expect(roundsToRun([], 0)).toBe(1)
  })
})

describe('logging a round', () => {
  it('fills the first empty circle with the given time', () => {
    const row = { weight: 20, reps: [1, null, null], setTimes: [s(1), null, null] }
    expect(fillNextRound(row, s(185))).toEqual({ weight: 20, reps: [1, 1, null], setTimes: [s(1), s(185), null] })
  })
  it('fills a gap a hand edit left before later rounds', () => {
    const row = { weight: 0, reps: [null, 1, null] }
    expect(fillNextRound(row, s(65)).reps).toEqual([1, 1, null])
  })
  it('appends and fills in one change when every circle is ticked', () => {
    const row = { weight: 0, reps: [1, 1, 1] as (number | null)[] }
    expect(fillNextRound(row, s(65))).toEqual({ weight: 0, reps: [1, 1, 1, 1], setTimes: [null, null, null, s(65)] })
  })
})
