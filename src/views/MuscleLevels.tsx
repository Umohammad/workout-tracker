import { useEffect, useState, useSyncExternalStore } from 'react'
import { useStore } from '../store'
import { AppData, MUSCLE_COLORS } from '../types'
import {
  LEVEL_RULES,
  floorText,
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
// better than a minute. One clock for every reader (the tab dot and the Home
// section), so they always agree on the minute: it ticks every minute and when
// the app comes back to the front (a phone may have slept for hours), and it
// stops when nothing is listening.
const minute = (t: number) => Math.floor(t / 60_000) * 60_000
let clockNow = minute(Date.now())
const clockListeners = new Set<() => void>()
let stopClock: (() => void) | null = null

function tick() {
  const next = minute(Date.now())
  if (next === clockNow) return
  clockNow = next
  clockListeners.forEach(l => l())
}

function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener)
  if (!stopClock) {
    tick()
    const id = window.setInterval(tick, 60_000)
    const onShow = () => {
      if (document.visibilityState === 'visible') tick()
    }
    document.addEventListener('visibilitychange', onShow)
    stopClock = () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onShow)
    }
  }
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0 && stopClock) {
      stopClock()
      stopClock = null
    }
  }
}

const useMinuteClock = () => useSyncExternalStore(subscribeClock, () => clockNow)

// One replay per change to the log, shared by every reader. Keyed on what the
// levels actually read, so an edit elsewhere in the data (settings, workouts)
// does not replay it.
let cache: { sessions: unknown; exercises: unknown; unit: unknown; settings: unknown; now: number; result: MuscleLevelsResult } | null = null
function levelsFor(data: AppData, now: number): MuscleLevelsResult {
  const unit = data.settings?.unit
  if (cache && cache.sessions === data.sessions && cache.exercises === data.exercises && cache.unit === unit && cache.settings === data.settings && cache.now === now)
    return cache.result
  const result = muscleLevels(data, now)
  cache = { sessions: data.sessions, exercises: data.exercises, unit, settings: data.settings, now, result }
  return result
}

export function useMuscleLevels(): MuscleLevelsResult {
  const { data } = useStore()
  return levelsFor(data, useMinuteClock())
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
  at_floor: '#94a3b8',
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
      return `Losing ${pct(m.lossRatePerDay)} a day`
    case 'at_floor':
      return floorText()
  }
  // Hours under a day: a deadline of 02:00 "tomorrow" is really tonight.
  if (m.hoursLeft < 24) return `${Math.max(1, Math.ceil(m.hoursLeft))} h left`
  const deadline = new Date(now + m.hoursLeft * 3600_000)
  if (localDay(deadline.getTime()) === localDay(now + 86400_000) && deadline.getHours() >= 6) return 'Train by tomorrow'
  if (m.hoursLeft < 48) return `${Math.floor(m.hoursLeft)} h left`
  return `${Math.floor(m.hoursLeft / 24)} d left`
}

// For the alert banner: when, said the way you would say it.
function deadline(m: MuscleLevel, now: number): string {
  if (m.status === 'decaying') return `losing ${pct(m.lossRatePerDay)} a day`
  if (m.hoursLeft < 24) return `${Math.max(1, Math.ceil(m.hoursLeft))} h left`
  const at = new Date(now + m.hoursLeft * 3600_000)
  const day = localDay(at.getTime()) === localDay(now + 86400_000) ? 'tomorrow' : at.toLocaleDateString(undefined, { weekday: 'short' })
  return `by ${day} ${at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
}

const xpText = (x: number) => (x < 1 ? 'under 1' : String(Math.round(x)))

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

function readSeen(version: number): Partial<Record<LevelMuscle, number>> {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY + '-v' + version) ?? '{}')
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
        <span className="sub">{m.weeklyTarget === undefined ? ` · a common guide is ${min}–${max} hard sets a week` : ` · target ${m.weeklyTarget} estimated direct sets`}</span>
      </div>
      {m.weeklyTarget !== undefined && <div>Training XP: {Math.round(m.trainingXP ?? 0)} · milestone XP: {m.progressionXP ?? 0} · rebuilding XP: {Math.round(m.rebuildXP ?? 0)}</div>}
      {(m.milestones ?? []).slice(-3).reverse().map(p => <div key={p.at + p.exercise} className="lvbonus">Milestone: {p.exercise} +{Math.round(p.improvement * 100)}% · +{p.xp} XP</div>)}
      <div>
        Peak: {Math.round(m.peakXp)} XP
        {m.rebuilding && <span className="lvbonus"> · rebuilding at ×{LEVEL_RULES.rebuildMultiplier} until back to peak</span>}
      </div>
      {m.status === 'untrained' ? (
        <div className="sub">Nothing to lose yet: the bar starts with the first set.</div>
      ) : m.status === 'at_floor' ? (
        <div className="sub">
          At its floor ({pct(LEVEL_RULES.floorOfPeak)} of peak): losing nothing more. Training it rebuilds the lost XP at ×{LEVEL_RULES.rebuildMultiplier}.{' '}
          {Math.round(m.xpLostToDecay)} XP lost to decay so far.
        </div>
      ) : m.status === 'decaying' ? (
        <div className="lvwarn">
          Losing about {xpText(m.xpLossPerDayIfNeglected)} XP a day ({pct(m.lossRatePerDay)}). {Math.round(m.xpLostToDecay)} XP lost so far. Any hard set
          stops the loss; filling the bar ({1 / LEVEL_RULES.barPerSet} hard sets) also resets the rate.
        </div>
      ) : (
        <div className="sub">
          {m.xpLossPerDayIfNeglected > 0
            ? `If neglected: starts losing about ${xpText(m.xpLossPerDayIfNeglected)} XP a day (${pct(m.nextLossRatePerDay)}) in ${spanText(m.hoursLeft)}.`
            : `If neglected: the bar empties in ${spanText(m.hoursLeft)}, but it is at its floor and would lose nothing.`}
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
  const version = r.version ?? 1
  const [seen] = useState(() => ({ version, levels: readSeen(version) }))
  useEffect(() => {
    try {
      localStorage.setItem(SEEN_KEY + '-v' + version, JSON.stringify(Object.fromEntries(r.muscles.map(m => [m.muscle, m.level]))))
    } catch {
      // Storage full or blocked: the marker is a nicety.
    }
  }, [r, version])

  const urgent = r.attention.some(m => m.status === 'decaying' || m.hoursLeft < 24)
  const selected = r.muscles.find(m => m.muscle === open)

  return (
    <section className="levels">
      <h2 className="sectionhead">Muscle Levels{r.version === 2 ? ' V2' : ''}</h2>
      {r.version === 2 && <p className="sub">Consistency countdown and weekly volume are separate. Levels are game progress, not measured muscle recovery.</p>}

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
          const before = seen.version === version ? seen.levels[m.muscle] : undefined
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
                {m.weeklyTarget !== undefined && <>
                  <div className="lvxp">Week: {+m.effectiveSets7d.toFixed(1)}/{m.weeklyTarget} sets {m.weeklyRemaining === 0 ? '✓' : ''}</div>
                  <div className="lvbar"><span style={{ width: `${Math.min(100, m.effectiveSets7d / m.weeklyTarget * 100)}%`, background: MUSCLE_COLORS[m.muscle] }} /></div>
                </>}
              </div>
            </button>
          )
        })}
      </div>

      {selected && <Details m={selected} now={now} />}

      <details className="lvhow">
        <summary>How it works</summary>
        <ul>
          {rulesSummary(r.version).map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      </details>
    </section>
  )
}
