import { describe, expect, it } from 'vitest'
import { addSetTo, finishSession, localClock, logRep, removeLastSetFrom, type SetRow } from '../src/sessions'
import type { AppData, Session } from '../src/types'

const row = (reps: (number | null)[], setTimes?: (number | null)[]): SetRow => ({ weight: 100, reps, ...(setTimes ? { setTimes } : {}) })

describe('logRep', () => {
  it('stamps the time when an empty circle is logged', () => {
    const r = logRep(row([null, null]), 1, 5, 1000)
    expect(r.reps).toEqual([null, 5])
    expect(r.setTimes).toEqual([null, 1000])
  })

  it('keeps the first time on a correction', () => {
    const r = logRep(row([5, null], [1000, null]), 0, 4, 9000)
    expect(r.reps).toEqual([4, null])
    expect(r.setTimes).toEqual([1000, null])
  })

  it('clears the time when the circle is cleared, dropping setTimes once none are left', () => {
    const r = logRep(row([5, null], [1000, null]), 0, null, 9000)
    expect(r.reps).toEqual([null, null])
    expect(r.setTimes).toBeUndefined()
  })

  it('stamps nothing when at is null (editing a finished workout)', () => {
    const r = logRep(row([null, 5], [null, 1000]), 0, 5, null)
    expect(r.setTimes).toEqual([null, 1000])
    expect(logRep(row([null]), 0, 5, null).setTimes).toBeUndefined()
  })

  it('does not stamp a set that was already logged without a time', () => {
    expect(logRep(row([5]), 0, 4, 9000).setTimes).toBeUndefined()
  })

  it('ignores out-of-range circles and non-finite clocks', () => {
    const r = row([null])
    expect(logRep(r, 3, 5, 1000)).toBe(r)
    expect(logRep(r, -1, 5, 1000)).toBe(r)
    expect(logRep(r, 0, 5, Number.NaN).setTimes).toBeUndefined()
  })

  it('repairs misaligned or junk setTimes', () => {
    const short = logRep(row([5, null, null], [1000]), 2, 5, 3000)
    expect(short.setTimes).toEqual([1000, null, 3000])
    const long = logRep(row([null], [1, 2, 3]), 0, 5, 4000)
    expect(long.setTimes).toEqual([4000])
    const junk = logRep({ weight: 1, reps: [5, null], setTimes: 'x' as unknown as number[] }, 1, 5, 2000)
    expect(junk.setTimes).toEqual([null, 2000])
    const nan = logRep(row([5, null], [Number.NaN, null]), 1, 5, 2000)
    expect(nan.setTimes).toEqual([null, 2000])
  })

  it('keeps other row fields', () => {
    const r = logRep({ ...row([null]), extra: 'x' } as SetRow & { extra: string }, 0, 5, 1)
    expect(r.extra).toBe('x')
    expect(r.weight).toBe(100)
  })
})

describe('addSetTo / removeLastSetFrom', () => {
  it('keeps setTimes aligned with reps', () => {
    const added = addSetTo(row([5, 5], [1000, 2000]))
    expect(added.reps).toEqual([5, 5, null])
    expect(added.setTimes).toEqual([1000, 2000, null])
    const logged = logRep(added, 2, 5, 3000)
    expect(logged.setTimes).toEqual([1000, 2000, 3000])
    const removed = removeLastSetFrom(addSetTo(logged))
    expect(removed.reps).toEqual([5, 5, 5])
    expect(removed.setTimes).toEqual([1000, 2000, 3000])
  })

  it('never leaves a time on an empty slot', () => {
    const r = removeLastSetFrom(row([5, null], [1000, 2000]))
    expect(r.setTimes).toEqual([1000])
    expect(addSetTo(row([null], [5])).setTimes).toBeUndefined()
  })
})

describe('localClock', () => {
  it('stamps a finite offset and a zone when the runtime has one', () => {
    const c = localClock(new Date())
    expect(Number.isFinite(c.utcOffsetMin)).toBe(true)
    expect(Object.is(c.utcOffsetMin, -0)).toBe(false)
    expect(Number.isFinite(localClock(new Date('garbage')).utcOffsetMin)).toBe(true)
  })
})

describe('finishSession', () => {
  const data = {
    exercises: [{ id: 'bp', name: 'Bench', type: 'barbell', muscleGroup: 'Chest', goal: { kind: 'setsreps', sets: 3, reps: 5 } }],
    workouts: [],
    sessions: [],
    settings: { barWeight: 45, ezBarWeight: 25, plates: [], weightStep: 5, defaultTimerSec: 90, unit: 'lb' },
  } as unknown as AppData
  const s: Session = {
    id: 's',
    workoutId: '',
    workoutName: '',
    date: '2026-12-09',
    startedAt: 1000,
    finished: false,
    entries: [{ exerciseId: 'bp', goalKind: 'setsreps', weight: 100, targetSets: 1, targetReps: 5, reps: [5] }],
    notes: '',
  }

  it('stamps endedAt and names a blank session after the muscles worked', () => {
    const f = finishSession(data, s, 5000)
    expect(f).toMatchObject({ finished: true, endedAt: 5000, workoutName: 'Chest' })
  })

  it('keeps a given name', () => {
    expect(finishSession(data, { ...s, workoutName: 'Push' }, 5000).workoutName).toBe('Push')
  })

  it('does not move the end of an already finished session', () => {
    const once = finishSession(data, s, 5000)
    expect(finishSession(data, once, 99_000).endedAt).toBe(5000)
    expect(finishSession(data, { ...s, finished: true }, 99_000).endedAt).toBeUndefined()
  })
})
