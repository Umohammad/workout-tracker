import { useEffect } from 'react'
import { useStore } from '../store'
import { useNav } from '../nav'
import { createEmptySession, createSession, formatDate, sessionTitle } from '../sessions'
import { Workout, pinnedFirst, todayStr, uid } from '../types'
import { dismissPlan, refreshCoach, startPlan, useCoachState } from '../coach'
import { itemTarget, type PlannedWorkout } from '../../api/_lib/plans.js'
import MuscleLevels from './MuscleLevels'

// "Today", "Tomorrow", or the date; an undated plan is for whenever you next train.
function planWhen(date: string | null, today: string): string {
  if (!date) return 'Next workout'
  if (date === today) return 'Today'
  const days = Math.round((Date.parse(date + 'T12:00:00') - Date.parse(today + 'T12:00:00')) / 86400000)
  if (days === 1) return 'Tomorrow'
  if (days === -1) return 'Yesterday'
  return formatDate(date)
}

export default function Home() {
  const { data, update } = useStore()
  const { go } = useNav()

  const inProgress = data.sessions.filter(s => !s.finished)
  const recent = [...data.sessions]
    .filter(s => s.finished)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 5)

  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000
  const thisWeek = data.sessions.filter(s => s.finished && s.startedAt >= weekAgo).length

  const start = (w: Workout) => {
    const existing = inProgress.find(s => s.workoutId === w.id)
    if (existing) {
      go({ name: 'session', sessionId: existing.id })
      return
    }
    const session = createSession(data, w)
    update(d => ({ ...d, sessions: [...d.sessions, session] }))
    go({ name: 'session', sessionId: session.id })
  }

  const newWorkout = () => {
    const w: Workout = { id: uid(), name: 'New Workout', exerciseIds: [] }
    update(d => ({ ...d, workouts: [...d.workouts, w] }))
    go({ name: 'editWorkout', workoutId: w.id })
  }

  const startFreeform = () => {
    const session = createEmptySession()
    update(d => ({ ...d, sessions: [...d.sessions, session] }))
    go({ name: 'session', sessionId: session.id })
  }

  // Workouts a coach queued. One that has been started shows as the session it
  // became, in the resume cards above, so only the waiting ones are listed.
  const coach = useCoachState()
  const today = todayStr()
  const queued = coach.plans.filter(p => p.status === 'planned')
  useEffect(() => void refreshCoach(), [])

  const startQueued = (p: PlannedWorkout) => {
    const sessionId = startPlan(p)
    if (sessionId) go({ name: 'session', sessionId })
  }

  const skipQueued = (p: PlannedWorkout) => {
    if (window.confirm(`Remove "${p.name}" from your queue? ${p.coachName} will see that you skipped it.`)) dismissPlan(p)
  }

  const togglePin = (id: string) =>
    update(d => ({
      ...d,
      workouts: d.workouts.map(w => (w.id === id ? { ...w, pinned: !w.pinned } : w)),
    }))

  return (
    <div className="page">
      <header className="pagehead">
        <h1>Train</h1>
        <div className="headright">
          {thisWeek > 0 && <span className="weekchip">🔥 {thisWeek} this week</span>}
          <button className="headstart" onClick={startFreeform}>
            Start Workout
          </button>
        </div>
      </header>

      {inProgress.map(s => (
        <button key={s.id} className="card resumecard" onClick={() => go({ name: 'session', sessionId: s.id })}>
          <div>
            <strong>{sessionTitle(data, s)}</strong>
            <div className="sub">In progress · {formatDate(s.date)} — tap to resume</div>
          </div>
          <span className="resumebadge">▶ Resume</span>
        </button>
      ))}

      {queued.length > 0 && (
        <>
          <h2 className="sectionhead">From your coach</h2>
          {queued.map(p => (
            <div key={p.id} className="card plancard">
              <div className="plancard-head">
                <div>
                  <strong>{p.name}</strong>
                  <div className="sub">
                    <span className={'planwhen' + (p.date && p.date < today ? ' late' : '')}>{planWhen(p.date, today)}</span> · {p.coachName}
                  </div>
                </div>
                <button className="startbtn" onClick={() => startQueued(p)}>Start</button>
              </div>
              {p.notes && <p className="plannote">{p.notes}</p>}
              <ul className="planitems">
                {p.items.map((item, i) => (
                  <li key={i}>
                    <span>{item.name}</span>
                    <span className="plantarget">{itemTarget(item, data.settings.unit)}</span>
                    {item.note && <span className="planitemnote">{item.note}</span>}
                  </li>
                ))}
              </ul>
              <button className="linkbtn planskip" onClick={() => skipQueued(p)}>Remove from queue</button>
            </div>
          ))}
        </>
      )}

      <MuscleLevels />

      <h2 className="sectionhead">Saved Workouts</h2>
      {data.workouts.length === 0 && (
        <p className="sub">No Saved Workouts yet — create one below, or tap Start Workout to log as you go.</p>
      )}
      {pinnedFirst(data.workouts).map(w => {
        const names = w.exerciseIds
          .map(id => data.exercises.find(e => e.id === id)?.name)
          .filter(Boolean) as string[]
        const active = inProgress.find(s => s.workoutId === w.id)
        return (
          <div key={w.id} className={'card workoutcard' + (w.pinned ? ' pinned' : '')}>
            <button
              className={'pinbtn' + (w.pinned ? ' on' : '')}
              onClick={() => togglePin(w.id)}
              aria-label={w.pinned ? 'Unpin workout' : 'Pin workout'}
            >
              {w.pinned ? '★' : '☆'}
            </button>
            <div className="workoutcard-info" onClick={() => start(w)}>
              <strong>{w.name}</strong>
              <div className="sub">{names.length ? names.join(' · ') : 'No exercises yet — tap ✎ to add some'}</div>
            </div>
            <div className="workoutcard-btns">
              <button className="iconbtn" onClick={() => go({ name: 'editWorkout', workoutId: w.id })} aria-label="Edit workout">✎</button>
              <button className={'startbtn' + (active ? ' resume' : '')} onClick={() => start(w)}>
                {active ? 'Resume' : 'Start'}
              </button>
            </div>
          </div>
        )
      })}

      <button className="bigbtn" onClick={newWorkout}>＋ New Saved Workout</button>

      {recent.length > 0 && (
        <>
          <h2 className="sectionhead">Recent sessions</h2>
          {recent.map(s => (
            <button key={s.id} className="card historyrow" onClick={() => go({ name: 'history' })}>
              <span>{sessionTitle(data, s)}</span>
              <span className="sub">{formatDate(s.date)}</span>
            </button>
          ))}
          <button className="linkbtn" onClick={() => go({ name: 'history' })}>Full history ›</button>
        </>
      )}
    </div>
  )
}
