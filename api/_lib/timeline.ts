// The workout timeline: when each session started and ended and when every set
// was logged, shaped for an AI agent that lines it up against timestamped heart
// rate from a watch.
//
// Everything here reads stored data defensively. The phone's upload check
// (validate.ts) is deliberately loose so a sync is never rejected, which means
// any field below can be missing, the wrong type, or nonsense from a clock that
// jumped. Nothing in this file may throw on stored data, and nothing may invent
// a time: a window always ends at the last thing the phone actually recorded,
// never at "now".
import type { AppData } from '../../src/types.js'

export const MAX_TIMELINE_SESSIONS = 50
export const DEFAULT_TIMELINE_SESSIONS = 5

const MIN = 60_000
const HOUR = 60 * MIN

// Gaps longer than this split a session into separate bouts: a workout saved
// and resumed later is two stretches of activity, not one long one.
export const BOUT_GAP_MS = 45 * MIN
// Start was tapped this close before the first set: trust it as the start.
export const START_TRUST_MS = 30 * MIN
// Finish was tapped this close after the last set: trust it as the end.
export const FINISH_TRUST_MS = 20 * MIN
// Sets of one exercise logged this close together were typed in after the fact.
export const BATCH_MS = 10_000
// An unfinished session quiet for longer than this was most likely forgotten.
export const STALE_MS = 3 * HOUR
// Clock tolerance either side: a set before Start, or a time in the future.
export const SKEW_MS = 5 * MIN
// How far startedAt may sit from noon of the session's own date and still be
// believed (a whole day either side, plus the widest time zones).
export const START_DATE_TOLERANCE_MS = 36 * HOUR

export interface TimelineOptions {
  now: Date
  date?: string
  from?: string
  to?: string
  sessions?: number
}

type Rec = Record<string, unknown>
const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown, max = 100): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const round1 = (n: number) => Math.round(n * 10) / 10

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

// A real calendar day in YYYY-MM-DD, or null.
function parseDay(s: unknown): string | null {
  if (typeof s !== 'string') return null
  const m = DATE_RE.exec(s.trim())
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = new Date(Date.UTC(y, mo - 1, d))
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null
  return m[0]
}

// A UTC offset a phone could really report: whole minutes, -12:00 to +14:00.
function validOffset(v: unknown): number | null {
  const n = num(v)
  if (n === null || n < -720 || n > 840) return null
  return Math.round(n)
}

function validZone(v: unknown): string | undefined {
  const s = str(v, 64)
  return s && /^[A-Za-z0-9_+\-/]+$/.test(s) ? s : undefined
}

// ISO-8601 with the local offset, e.g. 2026-12-09T18:04:11-06:00. Seconds are
// enough to join against heart-rate samples; the epoch ms beside it is exact.
export function isoWithOffset(ms: number, offsetMin: number): string {
  const d = new Date(ms + offsetMin * MIN)
  const p = (n: number) => String(n).padStart(2, '0')
  const sign = offsetMin < 0 ? '-' : '+'
  const abs = Math.abs(offsetMin)
  return (
    `${String(d.getUTCFullYear()).padStart(4, '0')}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` +
    `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  )
}

// ---------- output shape ----------
type SetKind = 'set' | 'drop' | 'round'

interface TimedSet {
  ms: number
  local: string
  ex: number // index into the session's `exercises`
  kind: SetKind
  n: number // set number within its row of circles, from 1
  drop?: number // which drop, from 1, for kind 'drop'
  weight: number | null
  reps: number
  workSec?: number // interval rounds: seconds of work that ended at `ms`
  bout: number // index into the session's `bouts`
  batch?: true
}

interface Bout {
  start: number
  startLocal: string
  startFrom: 'start tap' | 'first set'
  end: number
  endLocal: string
  endFrom: 'finish tap' | 'last set'
  minutes: number
  sets: number
}

type Clock = 'timed' | 'start only' | 'none'

interface TimelineSession {
  id: string
  name: string
  date: string
  status: 'finished' | 'in progress'
  stale?: true
  clock: Clock
  tz: string
  utcOffsetMin: number
  tzSource: 'recorded' | 'assumed' | 'assumed UTC'
  startedAt: number | null
  startedAtLocal?: string
  endedAt: number | null
  endedAtLocal?: string
  timedSets: number
  untimedSets: number
  activeMinutes?: number
  bouts?: Bout[]
  exercises?: { name: string; muscle: string | null }[]
  sets?: TimedSet[]
  flags?: string[]
}

const HOW_TO_READ = [
  'Sessions are newest first; sets within a session are oldest first. Every time is given twice: `ms` is epoch milliseconds (UTC, exact) and `local` is ISO-8601 carrying the phone\'s UTC offset at the time the session started.',
  'A set\'s time is when it was LOGGED (the circle was tapped), which is normally the moment the set ended, so the effort sits in the seconds before it. For kind "round" (an interval round), `workSec` is how long the work lasted, so the work started about that many seconds earlier. kind "drop" is a drop set at the lighter `weight` shown; `ex` indexes the session\'s `exercises` list; weights are in `unit`.',
  'bouts are the windows to join heart rate against. A session splits into bouts wherever consecutive sets are more than 45 minutes apart (it was saved and resumed later). A bout starts at the Start tap only if the first set came within 30 minutes of it, otherwise at the first logged set (startFrom "first set", so real effort began a set earlier). The last bout ends at the Finish tap only if it came 0-20 minutes after the last set, otherwise at the last set (endFrom "last set"). Nothing is ever extended to the present.',
  'clock: "timed" = has set times; "start only" = only the Start tap is known (all history before set timing, and demo data): no duration is known, do not invent one; "none" = not even the start time is believable.',
  'tzSource: "recorded" = the phone stamped its zone; "assumed" = borrowed from the nearest session in time that has one; "assumed UTC" = no session has one yet, so `local` is UTC and only `ms` is trustworthy.',
  'untimedSets = sets with reps but no usable time (logged before timing existed, edited after finishing, or the time was scrubbed). Session flags: batch_logged = sets of one exercise logged within 10 s of each other (marked batch:true): those times are when they were typed in, not when they were done. resumed = more than one bout. stale = unfinished and no activity for 3+ hours, probably forgotten rather than still training. start_estimated = Start was tapped well before the first set. finish_late = Finish was tapped 20+ minutes after the last set. finish_ignored = the Finish time was impossible (before the last set, or in the future). times_scrubbed = some set times were impossible (before Start, in the future, or not a number) and were dropped.',
]

// ---------- reading one session ----------
interface ExerciseInfo {
  name: string
  muscle: string | null
}

interface RawSet {
  ms: number
  exId: string
  kind: SetKind
  n: number
  drop?: number
  weight: number | null
  reps: number
  workSec?: number
}

interface ReadSession {
  id: string
  name: string
  date: string
  dateDay: string | null
  finished: boolean
  startedAt: number | null // only when believable
  endedAtRaw: number | null
  tz?: string
  offset: number | null
  logged: number // sets with reps, timed or not
  timed: RawSet[]
  untimed: number
  scrubbed: number
  exerciseIds: string[]
  sortKey: number
}

function believableStart(startedAt: number | null, day: string | null, now: number): number | null {
  if (startedAt === null) return null
  if (startedAt > now + SKEW_MS) return null
  if (day) {
    const noon = Date.parse(day + 'T12:00:00Z')
    if (Math.abs(startedAt - noon) > START_DATE_TOLERANCE_MS) return null
  } else if (startedAt < Date.UTC(2000, 0, 1)) {
    return null
  }
  return startedAt
}

function readSession(raw: Rec, now: number): ReadSession {
  const dateDay = parseDay(raw.date)
  const startedAt = believableStart(num(raw.startedAt), dateDay, now)
  // Without a believable start, a set time is checked against the session's
  // own date instead.
  const noon = dateDay ? Date.parse(dateDay + 'T12:00:00Z') : null
  const earliest =
    startedAt !== null ? startedAt - SKEW_MS : noon !== null ? noon - START_DATE_TOLERANCE_MS : Date.UTC(2000, 0, 1)

  const timed: RawSet[] = []
  const exerciseIds: string[] = []
  let logged = 0
  let untimed = 0
  let scrubbed = 0

  for (const en of arr(raw.entries)) {
    if (!isObj(en)) continue
    const exId = typeof en.exerciseId === 'string' ? en.exerciseId : ''
    const interval = en.goalKind === 'interval'
    const spec = isObj(en.intervalSpec) ? en.intervalSpec : null
    const workSec = interval && spec ? num(spec.activeSec) : null
    const rows: { reps: unknown[]; times: unknown; weight: number | null; drop?: number }[] = [
      { reps: arr(en.reps), times: en.setTimes, weight: num(en.weight) },
      ...arr(en.drops)
        .filter(isObj)
        .map((d, k) => ({ reps: arr(d.reps), times: d.setTimes, weight: num(d.weight), drop: k + 1 })),
    ]
    let any = false
    for (const row of rows) {
      const times = arr(row.times)
      row.reps.forEach((r, i) => {
        const reps = num(r)
        if (reps === null || reps < 0) return
        any = true
        logged++
        const t = times[i]
        if (t === null || t === undefined) {
          untimed++
          return
        }
        const ms = num(t)
        if (ms === null || ms < earliest || ms > now + SKEW_MS) {
          untimed++
          scrubbed++
          return
        }
        timed.push({
          ms,
          exId,
          kind: row.drop ? 'drop' : interval ? 'round' : 'set',
          n: i + 1,
          ...(row.drop ? { drop: row.drop } : {}),
          weight: row.weight,
          reps,
          ...(interval && workSec !== null && workSec > 0 ? { workSec } : {}),
        })
      })
    }
    if (any && !exerciseIds.includes(exId)) exerciseIds.push(exId)
  }
  timed.sort((a, b) => a.ms - b.ms)

  const sortKey = startedAt ?? (noon !== null ? noon : timed.length ? timed[timed.length - 1].ms : 0)
  return {
    id: str(raw.id, 64),
    name: str(raw.workoutName),
    date: dateDay ?? str(raw.date, 20),
    dateDay,
    finished: raw.finished === true,
    startedAt,
    endedAtRaw: num(raw.endedAt),
    tz: validZone(raw.tz),
    offset: validOffset(raw.utcOffsetMin),
    logged,
    timed,
    untimed,
    scrubbed,
    exerciseIds,
    sortKey,
  }
}

// The offset to show a session in: its own, else the nearest session in time
// that recorded one, else UTC.
function zoneFor(s: ReadSession, all: ReadSession[]): Pick<TimelineSession, 'tz' | 'utcOffsetMin' | 'tzSource'> {
  const label = (off: number) => `UTC${isoWithOffset(0, off).slice(-6)}`
  if (s.offset !== null) return { tz: s.tz ?? label(s.offset), utcOffsetMin: s.offset, tzSource: 'recorded' }
  let best: ReadSession | null = null
  for (const o of all) {
    if (o.offset === null) continue
    if (!best || Math.abs(o.sortKey - s.sortKey) < Math.abs(best.sortKey - s.sortKey)) best = o
  }
  if (best && best.offset !== null) return { tz: best.tz ?? label(best.offset), utcOffsetMin: best.offset, tzSource: 'assumed' }
  return { tz: 'UTC', utcOffsetMin: 0, tzSource: 'assumed UTC' }
}

function buildSession(s: ReadSession, all: ReadSession[], exById: Map<string, ExerciseInfo>, now: number): TimelineSession {
  const zone = zoneFor(s, all)
  const off = zone.utcOffsetMin
  const loc = (ms: number) => isoWithOffset(ms, off)
  const flags: string[] = []

  const exInfo = (id: string): ExerciseInfo => exById.get(id) ?? { name: '(deleted exercise)', muscle: null }
  let name = s.name
  if (!name) {
    const groups: string[] = []
    for (const id of s.exerciseIds) {
      const g = exById.get(id)?.muscle
      if (g && !groups.includes(g)) groups.push(g)
    }
    name = groups.join(' - ') || 'Workout'
  }

  // A Finish tap is only a usable time when it is a real number not in the future.
  let endedAt = s.endedAtRaw
  if (endedAt !== null && (endedAt > now + SKEW_MS || (s.startedAt !== null && endedAt < s.startedAt - SKEW_MS))) {
    endedAt = null
    flags.push('finish_ignored')
  }

  const out: TimelineSession = {
    id: s.id,
    name,
    date: s.date,
    status: s.finished ? 'finished' : 'in progress',
    clock: s.timed.length ? 'timed' : s.startedAt !== null ? 'start only' : 'none',
    ...zone,
    startedAt: s.startedAt,
    ...(s.startedAt !== null ? { startedAtLocal: loc(s.startedAt) } : {}),
    endedAt,
    ...(endedAt !== null ? { endedAtLocal: loc(endedAt) } : {}),
    timedSets: s.timed.length,
    untimedSets: s.untimed,
  }
  if (s.scrubbed) flags.push('times_scrubbed')

  const lastActivity = s.timed.length ? s.timed[s.timed.length - 1].ms : s.startedAt
  if (!s.finished && lastActivity !== null && now - lastActivity > STALE_MS) {
    out.stale = true
    flags.push('stale')
  }

  if (!s.timed.length) {
    if (flags.length) out.flags = flags
    return out
  }

  // Exercises in the order they were first logged.
  const exIndex = new Map<string, number>()
  const exercises: ExerciseInfo[] = []
  for (const t of s.timed) {
    if (!exIndex.has(t.exId)) {
      exIndex.set(t.exId, exercises.length)
      exercises.push(exInfo(t.exId))
    }
  }

  // Split into bouts at long gaps.
  const groups: RawSet[][] = [[s.timed[0]]]
  for (let i = 1; i < s.timed.length; i++) {
    if (s.timed[i].ms - s.timed[i - 1].ms > BOUT_GAP_MS) groups.push([])
    groups[groups.length - 1].push(s.timed[i])
  }

  const bouts: Bout[] = groups.map((g, k) => {
    const first = g[0].ms
    const last = g[g.length - 1].ms
    let start = first
    let startFrom: Bout['startFrom'] = 'first set'
    if (k === 0 && s.startedAt !== null && first - s.startedAt <= START_TRUST_MS) {
      // A set up to a few minutes before Start (clock skew) starts the bout itself.
      start = Math.min(s.startedAt, first)
      startFrom = start === s.startedAt ? 'start tap' : 'first set'
    } else if (k === 0) {
      flags.push('start_estimated')
    }
    let end = last
    let endFrom: Bout['endFrom'] = 'last set'
    if (k === groups.length - 1 && endedAt !== null) {
      if (endedAt >= last && endedAt - last <= FINISH_TRUST_MS) {
        end = endedAt
        endFrom = 'finish tap'
      } else if (endedAt < last) {
        flags.push('finish_ignored')
      } else {
        flags.push('finish_late')
      }
    }
    return {
      start,
      startLocal: loc(start),
      startFrom,
      end,
      endLocal: loc(end),
      endFrom,
      minutes: round1((end - start) / MIN),
      sets: g.length,
    }
  })
  if (bouts.length > 1) flags.push('resumed')

  // Batch logging: consecutive sets of one exercise logged within seconds.
  const sets: TimedSet[] = []
  const lastOfEx = new Map<string, TimedSet>()
  groups.forEach((g, k) => {
    for (const t of g) {
      const row: TimedSet = {
        ms: t.ms,
        local: loc(t.ms),
        ex: exIndex.get(t.exId) ?? 0,
        kind: t.kind,
        n: t.n,
        ...(t.drop ? { drop: t.drop } : {}),
        weight: t.weight,
        reps: t.reps,
        ...(t.workSec ? { workSec: t.workSec } : {}),
        bout: k,
      }
      const prev = lastOfEx.get(t.exId)
      if (prev && row.ms - prev.ms <= BATCH_MS) {
        prev.batch = true
        row.batch = true
      }
      lastOfEx.set(t.exId, row)
      sets.push(row)
    }
  })
  if (sets.some(x => x.batch)) flags.push('batch_logged')

  out.activeMinutes = round1(bouts.reduce((a, b) => a + b.minutes, 0))
  out.bouts = bouts
  out.exercises = exercises
  out.sets = sets
  const unique = [...new Set(flags)]
  if (unique.length) out.flags = unique
  return out
}

// ---------- selection ----------
export function workoutTimeline(data: AppData, opts: TimelineOptions): Record<string, unknown> {
  const nowMs = opts?.now instanceof Date && Number.isFinite(opts.now.getTime()) ? opts.now.getTime() : Date.now()
  const d = (isObj(data) ? data : {}) as Rec

  const wants = (v: unknown) => v !== undefined && v !== null && v !== ''
  let mode: 'date' | 'range' | 'recent' = 'recent'
  let day: string | null = null
  let from: string | null = null
  let to: string | null = null
  if (wants(opts?.date)) {
    day = parseDay(opts.date)
    if (!day) return { error: `date must be a real day as YYYY-MM-DD, got ${JSON.stringify(String(opts.date).slice(0, 40))}` }
    mode = 'date'
  } else if (wants(opts?.from) || wants(opts?.to)) {
    if (wants(opts.from)) {
      from = parseDay(opts.from)
      if (!from) return { error: `from must be a real day as YYYY-MM-DD, got ${JSON.stringify(String(opts.from).slice(0, 40))}` }
    }
    if (wants(opts.to)) {
      to = parseDay(opts.to)
      if (!to) return { error: `to must be a real day as YYYY-MM-DD, got ${JSON.stringify(String(opts.to).slice(0, 40))}` }
    }
    if (from && to && from > to) return { error: `from (${from}) is after to (${to})` }
    mode = 'range'
  }
  const reqN = num(opts?.sessions)
  const limit = reqN === null ? DEFAULT_TIMELINE_SESSIONS : Math.max(1, Math.min(MAX_TIMELINE_SESSIONS, Math.floor(reqN)))

  const exById = new Map<string, ExerciseInfo>()
  for (const e of arr(d.exercises)) {
    if (!isObj(e) || typeof e.id !== 'string') continue
    exById.set(e.id, { name: str(e.name) || '(unnamed exercise)', muscle: str(e.muscleGroup, 30) || null })
  }
  const settings = isObj(d.settings) ? d.settings : {}
  const unit = settings.unit === 'kg' ? 'kg' : 'lb'

  // Every readable session, including empty ones, so a time zone can be
  // borrowed from any of them.
  const all = arr(d.sessions)
    .filter(isObj)
    .map(raw => {
      try {
        return readSession(raw, nowMs)
      } catch {
        return null
      }
    })
    .filter((s): s is ReadSession => s !== null)

  let picked = all.filter(s => s.logged > 0)
  if (mode === 'date') picked = picked.filter(s => s.dateDay === day)
  if (mode === 'range') picked = picked.filter(s => s.dateDay !== null && (!from || s.dateDay >= from) && (!to || s.dateDay <= to))
  picked.sort((a, b) => b.sortKey - a.sortKey)
  const matched = picked.length
  const cap = mode === 'recent' ? limit : MAX_TIMELINE_SESSIONS
  picked = picked.slice(0, cap)

  const sessions = picked.map(s => buildSession(s, all, exById, nowMs))
  return {
    howToRead: HOW_TO_READ,
    order: 'newest session first; sets oldest first',
    unit,
    now: nowMs,
    selection:
      mode === 'date' ? { date: day } : mode === 'range' ? { from: from ?? 'earliest', to: to ?? 'latest' } : { mostRecent: limit },
    ...(mode !== 'recent' && matched > picked.length ? { truncated: `${matched} sessions matched; only the newest ${picked.length} are shown. Narrow the dates.` } : {}),
    sessions,
  }
}
