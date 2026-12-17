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
// Interval rounds spaced at least their work + rest apart (less this much for
// rounding) are genuine, however short: the auto timer stamps each round at
// its scheduled end, and 5 s on / 0 s off is a valid interval.
const ROUND_SLACK_MS = 1_500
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

// ISO-8601 with the local offset, e.g. 2026-12-09T18:04:11-06:00. Seconds are
// enough to join against heart-rate samples; the epoch ms beside it is exact.
// null for anything that would not format as a real date, so no output string
// can ever read "NaN".
export function isoWithOffset(ms: number, offsetMin: number): string | null {
  if (!Number.isFinite(ms) || !Number.isFinite(offsetMin)) return null
  const d = new Date(ms + Math.round(offsetMin) * MIN)
  if (!Number.isFinite(d.getTime())) return null
  const year = d.getUTCFullYear()
  if (year < 0 || year > 9999) return null
  const p = (n: number) => String(n).padStart(2, '0')
  const off = Math.round(offsetMin)
  const abs = Math.abs(off)
  return (
    `${String(year).padStart(4, '0')}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` +
    `${off < 0 ? '-' : '+'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  )
}

// ---------- time zones ----------
// An IANA zone name is the truth for local time: its offset is worked out for
// each instant, so a July session borrowing a zone recorded in December still
// reads in summer time, and a session spanning a DST change is right on both
// sides. Built once per zone name; null when the runtime does not know it.
const formatters = new Map<string, Intl.DateTimeFormat | null>()

function formatterFor(zone: string): Intl.DateTimeFormat | null {
  const cached = formatters.get(zone)
  if (cached !== undefined) return cached
  let f: Intl.DateTimeFormat | null = null
  if (zone.length <= 64 && /^[A-Za-z0-9_+\-/]+$/.test(zone)) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      })
    } catch {
      f = null
    }
  }
  // Zone names come from stored data; never let the cache grow without bound.
  if (formatters.size > 200) formatters.clear()
  formatters.set(zone, f)
  return f
}

// Minutes east of UTC in `zone` at the instant `ms`, or null.
export function zoneOffsetAt(zone: string, ms: number): number | null {
  if (!Number.isFinite(ms)) return null
  const f = formatterFor(zone)
  if (!f) return null
  try {
    const parts = f.formatToParts(new Date(ms))
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value)
    const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    return validOffset((wall - Math.floor(ms / 1000) * 1000) / MIN)
  } catch {
    return null
  }
}

const usableZone = (v: unknown): string | undefined => {
  const z = str(v, 64)
  return z && formatterFor(z) ? z : undefined
}

interface Zone {
  tz: string
  tzSource: 'recorded' | 'assumed' | 'assumed UTC'
  zone?: string // a usable IANA name: offsets computed per instant
  fixed: number // the offset when there is no usable name
}

const offsetLabel = (off: number) => `UTC${(isoWithOffset(0, off) ?? '+00:00').slice(-6)}`

function offsetAt(z: Zone, ms: number): number {
  return (z.zone ? zoneOffsetAt(z.zone, ms) : null) ?? z.fixed
}

const localOf = (z: Zone, ms: number): string | null => isoWithOffset(ms, offsetAt(z, ms))

// ---------- output shape ----------
type SetKind = 'set' | 'drop' | 'round'

interface TimedSet {
  ms: number
  local?: string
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
  startLocal?: string
  startFrom: 'start tap' | 'first set'
  end: number
  endLocal?: string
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
  tzSource: Zone['tzSource']
  // The raw button taps. Deliberately not called start/end: they are not the
  // activity window (Finish can be tapped long after the last set). bouts are.
  startTappedAt: number | null
  startTappedLocal?: string
  finishTappedAt: number | null
  finishTappedLocal?: string
  timedSets: number
  untimedSets: number
  activeMinutes?: number
  bouts?: Bout[]
  exercises?: { name: string; muscle: string | null }[]
  sets?: TimedSet[]
  flags?: string[]
}

const HOW_TO_READ = [
  'Sessions are newest first; sets within a session are oldest first. Every time is given twice: `ms`-style fields are epoch milliseconds (UTC, exact) and `...Local`/`local` fields are ISO-8601 carrying the UTC offset in force at that instant in the session\'s zone `tz` (daylight saving included). `utcOffsetMin` is the offset at the session\'s start.',
  'A set\'s time is when it was LOGGED (the circle was tapped), which is normally the moment the set ended, so the effort sits in the seconds before it. For kind "round" (an interval round), `workSec` is how long the work lasted, so the work started about that many seconds earlier. kind "drop" is a set after a weight change, at the `weight` shown (heavier or lighter than the main sets: compare the weights; `drop` numbers the change from 1); `ex` indexes the session\'s `exercises` list; weights are in `unit`.',
  'bouts are the ONLY activity windows: join heart rate against bout start..end. A session splits into bouts wherever consecutive sets are more than 45 minutes apart (it was saved and resumed later). A bout starts at the Start tap only if the first set came within 30 minutes of it, otherwise at the first logged set (startFrom "first set", so real effort began a set earlier). The last bout ends at the Finish tap only if it came 0-20 minutes after the last set, otherwise at the last set (endFrom "last set"). Nothing is ever extended to the present.',
  'startTappedAt / finishTappedAt are the raw Start and Finish button taps, for reference only. They are NOT the workout\'s start and end: Start can be tapped long before training and Finish long after it (see finish_late). finishTappedAt is null when there was no tap or the tap was impossible.',
  'clock: "timed" = has set times; "start only" = only the Start tap is known (all history before set timing, and demo data): no duration is known, do not invent one; "none" = not even the start time is believable.',
  'tzSource: "recorded" = the phone stamped its zone; "assumed" = this session recorded none, so the zone of the nearest session in time that has one is used (offsets still worked out for this session\'s own dates); "assumed UTC" = no session has one yet, so `local` is UTC and only the epoch ms is trustworthy.',
  'untimedSets = sets with reps but no usable time (logged before timing existed, edited after finishing, or the time was scrubbed). Session flags: batch_logged = ordinary sets of one exercise logged within 10 s of each other (marked batch:true): those times are when they were typed in, not when they were done (interval rounds spaced by their work + rest are never flagged). resumed = more than one bout. stale = unfinished and no activity for 3+ hours, probably forgotten rather than still training. start_estimated = Start was tapped well before the first set. finish_late = Finish was tapped 20+ minutes after the last set. finish_ignored = the Finish time was impossible (before the last set, before Start, or in the future) and was dropped. times_scrubbed = some set times were impossible (before Start, in the future, or not a number) and were dropped.',
  'date / from / to select sessions whose start date is in range OR that have a set logged on a day in range (local to the session\'s zone), so a workout that crosses midnight is found from either day.',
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
  periodMs?: number // interval rounds: work + rest, when known
}

interface ReadSession {
  id: string
  name: string
  date: string
  dateDay: string | null
  finished: boolean
  startedAt: number | null // only when believable
  endedAt: number | null // only when believable on its own (see readSession)
  endedRejected: boolean
  tz?: string
  offset: number | null
  logged: number // sets with reps, timed or not
  timed: RawSet[]
  untimed: number
  scrubbed: number
  exerciseIds: string[]
  sortKey: number
}

type SpecLookup = Map<string, { activeSec: number; restSec: number }>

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

function intervalSpecOf(v: unknown): { activeSec: number; restSec: number } | null {
  if (!isObj(v)) return null
  const activeSec = num(v.activeSec)
  if (activeSec === null || activeSec <= 0) return null
  const rest = num(v.restSec)
  return { activeSec, restSec: rest !== null && rest > 0 ? rest : 0 }
}

function readSession(raw: Rec, now: number, goalSpecs: SpecLookup): ReadSession {
  const dateDay = parseDay(raw.date)
  const startedAt = believableStart(num(raw.startedAt), dateDay, now)
  // Every recorded time (set or Finish) must fall in one window: from just
  // before Start (or, without a believable Start, a day and a half before the
  // session's date) to just after now.
  const noon = dateDay ? Date.parse(dateDay + 'T12:00:00Z') : null
  const earliest =
    startedAt !== null ? startedAt - SKEW_MS : noon !== null ? noon - START_DATE_TOLERANCE_MS : Date.UTC(2000, 0, 1)
  const latest = now + SKEW_MS
  const inWindow = (ms: number | null): ms is number => ms !== null && ms >= earliest && ms <= latest

  const timed: RawSet[] = []
  const exerciseIds: string[] = []
  let logged = 0
  let untimed = 0
  let scrubbed = 0

  for (const en of arr(raw.entries)) {
    if (!isObj(en)) continue
    const exId = typeof en.exerciseId === 'string' ? en.exerciseId : ''
    const interval = en.goalKind === 'interval'
    // The same spec the phone's timer would have run: the entry's snapshot,
    // else the exercise's goal.
    const spec = interval ? intervalSpecOf(en.intervalSpec) ?? goalSpecs.get(exId) ?? null : null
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
        if (!inWindow(ms)) {
          untimed++
          scrubbed++
          return
        }
        const round = !row.drop && interval
        timed.push({
          ms,
          exId,
          kind: row.drop ? 'drop' : round ? 'round' : 'set',
          n: i + 1,
          ...(row.drop ? { drop: row.drop } : {}),
          weight: row.weight,
          reps,
          ...(round && spec ? { workSec: spec.activeSec, periodMs: (spec.activeSec + spec.restSec) * 1000 } : {}),
        })
      })
    }
    if (any && !exerciseIds.includes(exId)) exerciseIds.push(exId)
  }
  timed.sort((a, b) => a.ms - b.ms)

  const endedRaw = raw.endedAt
  const endedNum = num(endedRaw)
  const endedAt = inWindow(endedNum) ? endedNum : null

  const sortKey = startedAt ?? (noon !== null ? noon : timed.length ? timed[timed.length - 1].ms : 0)
  return {
    id: str(raw.id, 64),
    name: str(raw.workoutName),
    date: dateDay ?? str(raw.date, 20),
    dateDay,
    finished: raw.finished === true,
    startedAt,
    endedAt,
    endedRejected: endedRaw !== undefined && endedRaw !== null && endedAt === null,
    tz: usableZone(raw.tz),
    offset: validOffset(raw.utcOffsetMin),
    logged,
    timed,
    untimed,
    scrubbed,
    exerciseIds,
    sortKey,
  }
}

const hasZone = (s: ReadSession) => s.tz !== undefined || s.offset !== null

function zoneOf(s: ReadSession, source: 'recorded' | 'assumed'): Zone {
  if (s.tz) return { tz: s.tz, tzSource: source, zone: s.tz, fixed: s.offset ?? zoneOffsetAt(s.tz, s.sortKey) ?? 0 }
  const off = s.offset ?? 0
  return { tz: offsetLabel(off), tzSource: source, fixed: off }
}

// The zone to show a session in: its own, else that of the nearest session in
// time that recorded one, else UTC.
function resolveZone(s: ReadSession, all: ReadSession[]): Zone {
  if (hasZone(s)) return zoneOf(s, 'recorded')
  let best: ReadSession | null = null
  for (const o of all) {
    if (!hasZone(o)) continue
    if (!best || Math.abs(o.sortKey - s.sortKey) < Math.abs(best.sortKey - s.sortKey)) best = o
  }
  if (best) return zoneOf(best, 'assumed')
  return { tz: 'UTC', tzSource: 'assumed UTC', fixed: 0 }
}

// Only set when the value formats; a field is left out rather than garbled.
function withLocal<K extends string>(key: K, z: Zone, ms: number | null): Partial<Record<K, string>> {
  const s = ms === null ? null : localOf(z, ms)
  return s ? ({ [key]: s } as Record<K, string>) : {}
}

function buildSession(s: ReadSession, zone: Zone, exById: Map<string, ExerciseInfo>, now: number): TimelineSession {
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

  // The Finish tap, if it survives every check below. A tap before the last
  // set is dropped outright: reported, it would cut the workout short for
  // anyone who reads it as the end.
  const last = s.timed.length ? s.timed[s.timed.length - 1].ms : null
  let finish = s.endedAt
  if (s.endedRejected) flags.push('finish_ignored')
  if (finish !== null && last !== null && finish < last) {
    finish = null
    flags.push('finish_ignored')
  }

  const refInstant = s.startedAt ?? (s.timed.length ? s.timed[0].ms : s.sortKey)
  const out: TimelineSession = {
    id: s.id,
    name,
    date: s.date,
    status: s.finished ? 'finished' : 'in progress',
    clock: s.timed.length ? 'timed' : s.startedAt !== null ? 'start only' : 'none',
    tz: zone.tz,
    utcOffsetMin: offsetAt(zone, refInstant),
    tzSource: zone.tzSource,
    startTappedAt: s.startedAt,
    ...withLocal('startTappedLocal', zone, s.startedAt),
    finishTappedAt: finish,
    ...withLocal('finishTappedLocal', zone, finish),
    timedSets: s.timed.length,
    untimedSets: s.untimed,
  }
  if (s.scrubbed) flags.push('times_scrubbed')

  const lastActivity = last ?? s.startedAt
  if (!s.finished && lastActivity !== null && now - lastActivity > STALE_MS) {
    out.stale = true
    flags.push('stale')
  }

  if (!s.timed.length || last === null) {
    const unique = [...new Set(flags)]
    if (unique.length) out.flags = unique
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
    const lastInBout = g[g.length - 1].ms
    let start = first
    let startFrom: Bout['startFrom'] = 'first set'
    if (k === 0 && s.startedAt !== null && first - s.startedAt <= START_TRUST_MS) {
      // A set up to a few minutes before Start (clock skew) starts the bout itself.
      start = Math.min(s.startedAt, first)
      startFrom = start === s.startedAt ? 'start tap' : 'first set'
    } else if (k === 0) {
      flags.push('start_estimated')
    }
    let end = lastInBout
    let endFrom: Bout['endFrom'] = 'last set'
    if (k === groups.length - 1 && finish !== null) {
      if (finish - lastInBout <= FINISH_TRUST_MS) {
        end = finish
        endFrom = 'finish tap'
      } else {
        flags.push('finish_late')
      }
    }
    return {
      start,
      ...withLocal('startLocal', zone, start),
      startFrom,
      end,
      ...withLocal('endLocal', zone, end),
      endFrom,
      minutes: round1((end - start) / MIN),
      sets: g.length,
    }
  })
  if (bouts.length > 1) flags.push('resumed')

  // Batch logging: consecutive sets of one exercise logged within seconds.
  // Interval rounds are judged against their own rhythm instead: rounds at
  // least work + rest apart are real however short, and rounds with no known
  // spec are left alone rather than guessed at.
  const sets: TimedSet[] = []
  const lastOfEx = new Map<string, { row: TimedSet; raw: RawSet }>()
  groups.forEach((g, k) => {
    for (const t of g) {
      const row: TimedSet = {
        ms: t.ms,
        ...withLocal('local', zone, t.ms),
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
      if (prev && t.ms - prev.raw.ms <= BATCH_MS) {
        const rounds = t.kind === 'round' && prev.raw.kind === 'round'
        const rhythm = rounds ? t.periodMs : undefined
        const genuine = rounds && (rhythm === undefined || t.ms - prev.raw.ms >= rhythm - ROUND_SLACK_MS)
        if (!genuine) {
          prev.row.batch = true
          row.batch = true
        }
      }
      lastOfEx.set(t.exId, { row, raw: t })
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
  let from: string | null = null
  let to: string | null = null
  if (wants(opts?.date)) {
    from = to = parseDay(opts.date)
    if (!from) return { error: `date must be a real day as YYYY-MM-DD, got ${JSON.stringify(String(opts.date).slice(0, 40))}` }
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
  const goalSpecs: SpecLookup = new Map()
  for (const e of arr(d.exercises)) {
    if (!isObj(e) || typeof e.id !== 'string') continue
    exById.set(e.id, { name: str(e.name) || '(unnamed exercise)', muscle: str(e.muscleGroup, 30) || null })
    const goal = isObj(e.goal) && e.goal.kind === 'interval' ? intervalSpecOf(e.goal) : null
    if (goal) goalSpecs.set(e.id, goal)
  }
  const settings = isObj(d.settings) ? d.settings : {}
  const unit = settings.unit === 'kg' ? 'kg' : 'lb'

  // Every readable session, including empty ones, so a time zone can be
  // borrowed from any of them.
  const all = arr(d.sessions)
    .filter(isObj)
    .map(raw => {
      try {
        return readSession(raw, nowMs, goalSpecs)
      } catch {
        return null
      }
    })
    .filter((s): s is ReadSession => s !== null)

  const inRange = (day: string | null) => day !== null && (!from || day >= from) && (!to || day <= to)
  const zones = new Map<ReadSession, Zone>()
  const zoneFor = (s: ReadSession) => {
    let z = zones.get(s)
    if (!z) zones.set(s, (z = resolveZone(s, all)))
    return z
  }

  let picked = all.filter(s => s.logged > 0)
  if (mode !== 'recent') {
    // The start date, or any set logged on a requested local day: a workout
    // that runs past midnight belongs to both days.
    picked = picked.filter(
      s => inRange(s.dateDay) || s.timed.some(t => inRange(localOf(zoneFor(s), t.ms)?.slice(0, 10) ?? null))
    )
  }
  picked.sort((a, b) => b.sortKey - a.sortKey)
  const matched = picked.length
  const cap = mode === 'recent' ? limit : MAX_TIMELINE_SESSIONS
  picked = picked.slice(0, cap)

  const sessions = picked.map(s => buildSession(s, zoneFor(s), exById, nowMs))
  return {
    howToRead: HOW_TO_READ,
    order: 'newest session first; sets oldest first',
    unit,
    now: nowMs,
    selection:
      mode === 'date' ? { date: from } : mode === 'range' ? { from: from ?? 'earliest', to: to ?? 'latest' } : { mostRecent: limit },
    ...(mode !== 'recent' && matched > picked.length ? { truncated: `${matched} sessions matched; only the newest ${picked.length} are shown. Narrow the dates.` } : {}),
    sessions,
  }
}
