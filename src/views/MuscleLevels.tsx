import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../store'
import { AppData, MUSCLE_COLORS } from '../types'
import {
  LEVEL_RULES,
  muscleLevels,
  rulesSummary,
  spanText,
  type LevelMuscle,
  type LevelStatus,
  type MuscleLevel,
  type MuscleLevelsResult,
} from '../../api/_lib/levels.js'

// ---------- shared clock and result ----------

// The levels move with time as well as with the log, but nothing here needs
// better than a minute. Ticks every minute and when the app comes back to the
// front (a phone may have slept for hours); stops when nothing is listening.
function useMinuteClock(): number {
  const [now, setNow] = useState(() => minute(Date.now()))
  useEffect(() => {
    const tick = () => setNow(minute(Date.now()))
    const id = window.setInterval(tick, 60_000)
    const onShow = () => {
      if (document.visibilityState === 'visible') tick()
    }
    document.addEventListener('visibilitychange', onShow)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onShow)
    }
  }, [])
  return now
}

const minute = (t: number) => Math.floor(t / 60_000) * 60_000

// Home and the tab bar both ask; replaying the log once per data/minute is enough.
let cache: { data: AppData; now: number; result: MuscleLevelsResult } | null = null
function levelsFor(data: AppData, now: number): MuscleLevelsResult {
  if (cache && cache.data === data && cache.now === now) return cache.result
  const result = muscleLevels(data, now)
  cache = { data, now, result }
  return result
}

export function useMuscleLevels(): MuscleLevelsResult {
  const { data } = useStore()
  const now = useMinuteClock()
  return useMemo(() => levelsFor(data, now), [data, now])
}

// The Train tab's dot: something is under a day from losing XP, or losing it.
// Its own component, so the minute clock re-renders only the dot, not the app.
export function LevelsDot() {
  const r = useMuscleLevels()
  if (!r.muscles.some(m => m.status === 'at_risk' || m.status === 'decaying')) return null
  return <span className="navdot" role="img" aria-label="A muscle is about to lose progress" />
}

// ---------- words ----------

const STATUS_COLOR: Record<LevelStatus, string> = {
  fresh: '#4ade80',
  ready: '#a3e635',
  due: '#fbbf24',
  at_risk: '#fb923c',
  decaying: '#f87171',
  untrained: 'var(--border)',
}

const pct = (x: number) => `${+(x * 100).toFixed(2)} %`

function localDay(t: number): string {
  const d = new Date(t)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

// The short line under each bar.
function caption(m: MuscleLevel, now: number): string {
  switch (m.status) {
    case 'untrained':
      return 'Not trained yet'
    case 'decaying':
      return m.atFloor ? `At the ${pct(LEVEL_RULES.floorOfPeak)} floor` : `Losing ${pct(m.lossRatePerDay)} a day`
  }
  if (m.hoursLeft < 24) return `${Math.max(1, Math.ceil(m.hoursLeft))} h left`
  const deadline = now + m.hoursLeft * 3600_000
  if (localDay(deadline) === localDay(now + 86400_000)) return 'Train by tomorrow'
  return `${Math.floor(m.hoursLeft / 24)} d left`
}

// For the alert banner: when, said the way you would say it.
function deadline(m: MuscleLevel, now: number): string {
  if (m.status === 'decaying') return m.atFloor ? 'at its floor' : `losing ${pct(m.lossRatePerDay)} a day`
  if (m.hoursLeft < 24) return `${Math.max(1, Math.ceil(m.hoursLeft))} h left`
  const at = new Date(now + m.hoursLeft * 3600_000)
  const day = localDay(at.getTime()) === localDay(now + 86400_000) ? 'tomorrow' : at.toLocaleDateString(undefined, { weekday: 'short' })
  return `by ${day} ${at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
}

function ago(t: number | null, now: number): string {
  if (t === null) return 'never'
  const h = (now - t) / 3600_000
  if (h < 1) return 'just now'
  if (h < 24) return `${Math.round(h)} h ago`
  const d = Math.round(h / 24)
  return d === 1 ? 'yesterday' : `${d} days ago`
}

// ---------- remembered levels, for the level-up marker ----------

const SEEN_KEY = 'workout-tracker-levels-seen'

function readSeen(): Partial<Record<LevelMuscle, number>> {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

// ---------- pieces ----------

function LevelRing({ m }: { m: MuscleLevel }) {
  const r = 15
  const c = 2 * Math.PI * r
  const color = MUSCLE_COLORS[m.muscle]
  return (
    <svg className="lvring" viewBox="0 0 36 36" aria-hidden="true">
      <circle cx="18" cy="18" r={r} fill="none" stroke="var(--border)" strokeWidth="3.5" />
      <circle
        cx="18"
        cy="18"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeDasharray={`${c * m.progress} ${c}`}
        transform="rotate(-90 18 18)"
        opacity={m.status === 'untrained' ? 0.35 : 1}
      />
      <text x="18" y="18" textAnchor="middle" dominantBaseline="central" fill={color}>
        {m.level}
      </text>
    </svg>
  )
}

function Details({ m, now }: { m: MuscleLevel; now: number }) {
  const { min, max } = LEVEL_RULES.weeklyGuide
  return (
    <div className="lvdetail card">
      <strong>{m.muscle}</strong>
      <div>Last trained: {ago(m.lastTrainedAt, now)}</div>
      <div>
        Last 7 days: {+m.effectiveSets7d.toFixed(1)} hard sets ({m.sets7d} logged)
        <span className="sub"> · a common guide is {min}–{max} hard sets a week</span>
      </div>
      <div>
        Peak: {Math.round(m.peakXp)} XP
        {m.rebuilding && <span className="lvbonus"> · rebuilding at ×{LEVEL_RULES.rebuildMultiplier} until back to peak</span>}
      </div>
      {m.status === 'untrained' ? (
        <div className="sub">Nothing to lose yet: the bar starts with the first set.</div>
      ) : m.status === 'decaying' ? (
        <div className="lvwarn">
          {m.atFloor
            ? `Holding at ${pct(LEVEL_RULES.floorOfPeak)} of peak.`
            : `Losing about ${Math.max(1, Math.round(m.xpLossPerDayIfNeglected))} XP a day (${pct(m.lossRatePerDay)}).`}{' '}
          {Math.round(m.xpLostToDecay)} XP lost so far. {1 / LEVEL_RULES.barPerSet} hard sets fill the bar and stop it.
        </div>
      ) : (
        <div className="sub">
          If neglected: starts losing about {Math.max(1, Math.round(m.xpLossPerDayIfNeglected))} XP a day ({pct(m.nextLossRatePerDay)}) in {spanText(m.hoursLeft)}.
          {m.xpLostToDecay >= 1 && ` ${Math.round(m.xpLostToDecay)} XP lost to decay so far.`}
        </div>
      )}
    </div>
  )
}

// ---------- the section ----------

export default function MuscleLevels() {
  const r = useMuscleLevels()
  const now = r.asOf
  const [open, setOpen] = useState<LevelMuscle | null>(null)

  // Levels as they were the last time Home was opened, so a change can be marked.
  const [seen] = useState(readSeen)
  useEffect(() => {
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(r.muscles.map(m => [m.muscle, m.level]))))
    } catch {
      // Storage full or blocked: the marker is a nicety.
    }
  }, [r])

  const urgent = r.attention.some(m => m.status === 'decaying' || m.hoursLeft < 24)
  const selected = r.muscles.find(m => m.muscle === open)

  return (
    <section className="levels">
      <h2 className="sectionhead">Muscle Levels</h2>

      {r.attention.length > 0 && (
        <div className={'lvalert' + (urgent ? ' red' : '')} role="status">
          <strong>{urgent ? 'Losing progress soon' : 'Coming due'}</strong>
          {r.attention.map(m => (
            <div key={m.muscle}>
              <button className="lvalert-name" onClick={() => setOpen(m.muscle)}>
                {m.muscle}
              </button>{' '}
              — {deadline(m, now)}
            </div>
          ))}
        </div>
      )}

      <div className="lvgrid">
        {r.muscles.map(m => {
          const before = seen[m.muscle]
          const change = before === undefined || before === m.level ? 0 : m.level > before ? 1 : -1
          return (
            <button
              key={m.muscle}
              className={'lvrow' + (open === m.muscle ? ' open' : '')}
              onClick={() => setOpen(open === m.muscle ? null : m.muscle)}
              aria-expanded={open === m.muscle}
            >
              <LevelRing m={m} />
              <div className="lvinfo">
                <div className="lvname">
                  {m.muscle}
                  {change > 0 && <span className="lvup">▲ Level up</span>}
                  {change < 0 && <span className="lvdown">▼</span>}
                </div>
                <div className="lvxp">
                  Lv {m.level} · {Math.floor(m.xpIntoLevel)}/{m.xpForLevel} XP
                </div>
                <div className="lvbar">
                  <span style={{ width: `${Math.round(m.bar * 100)}%`, background: STATUS_COLOR[m.status] }} />
                </div>
                <div className="lvcap" style={{ color: m.status === 'untrained' ? undefined : STATUS_COLOR[m.status] }}>
                  {caption(m, now)}
                </div>
              </div>
            </button>
          )
        })}
      </div>

      {selected && <Details m={selected} now={now} />}

      <details className="lvhow">
        <summary>How it works</summary>
        <ul>
          {rulesSummary().map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      </details>
    </section>
  )
}
