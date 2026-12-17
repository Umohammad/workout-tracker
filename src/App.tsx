import { useEffect, useRef, useState } from 'react'
import { AppData } from './types'
import { loadData, saveData, StoreCtx } from './store'
import { NavCtx, View, leavesWorkout } from './nav'
import { HistoryNav } from './history'
import { TimerBar, TimerCtx, useTimerState } from './timer'
import UpdatePrompt from './update'
import { installSyncTriggers, pushNow, scheduleSync } from './sync'
import { installCoachTriggers } from './coach'
import Home from './views/Home'
import SessionView from './views/SessionView'
import WorkoutEditor from './views/WorkoutEditor'
import ExerciseEditor from './views/ExerciseEditor'
import ExercisesView from './views/Exercises'
import History from './views/History'
import Reports from './views/Reports'
import SettingsView from './views/Settings'
import { LevelsDot } from './views/MuscleLevels'

export default function App() {
  const [data, setData] = useState<AppData>(loadData)
  const update = (fn: (d: AppData) => AppData) => {
    setData(d => {
      const nd = fn(d)
      saveData(nd)
      return nd
    })
  }
  // Screens live in browser history so the phone's back gesture goes back one
  // screen instead of closing the app (see history.ts).
  const [nav] = useState(() => new HistoryNav(window.history))
  const [view, setView] = useState<View>(nav.view)
  useEffect(() => {
    nav.listen(setView)
    const onPop = (e: PopStateEvent) => nav.onPop(e.state)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [nav])

  // Cloud copy for AI assistants (no-op until a sync key is set in Settings):
  // upload on launch, then after each burst of edits.
  const dataRef = useRef(data)
  dataRef.current = data
  const launched = useRef(false)
  useEffect(() => {
    if (launched.current) scheduleSync(data)
    else void pushNow(data)
    launched.current = true
  }, [data])
  useEffect(() => installSyncTriggers(() => dataRef.current), [])
  // Workouts a coach queued: fetched on launch and whenever the app comes back
  // to the front (also a no-op until sync is on).
  useEffect(() => installCoachTriggers(() => dataRef.current, update), [])
  const timerApi = useTimerState()
  // Leaving a workout stops the rest timer. (The interval auto timer lives on
  // its exercise tile and already stops when the tile goes away.)
  const prevView = useRef(view)
  useEffect(() => {
    if (leavesWorkout(prevView.current, view) && timerApi.timer) timerApi.stop()
    prevView.current = view
  }, [view])

  let content
  switch (view.name) {
    case 'home':
      content = <Home />
      break
    case 'session':
      content = <SessionView sessionId={view.sessionId} />
      break
    case 'editWorkout':
      content = <WorkoutEditor workoutId={view.workoutId} />
      break
    case 'editExercise':
      content = <ExerciseEditor exerciseId={view.exerciseId} back={view.back} addToWorkoutId={view.addToWorkoutId} addToSessionId={view.addToSessionId} />
      break
    case 'exercises':
      content = <ExercisesView />
      break
    case 'history':
      content = <History />
      break
    case 'progress':
      content = <Reports initialExerciseId={view.exerciseId} />
      break
    case 'settings':
      content = <SettingsView />
      break
  }

  // The exercise library is its own tab, and so is an exercise opened from it.
  const tab =
    view.name === 'progress' ? 'progress'
    : view.name === 'settings' ? 'settings'
    : view.name === 'history' ? 'history'
    : view.name === 'exercises' || (view.name === 'editExercise' && view.back.name === 'exercises') ? 'library'
    : 'home'

  return (
    <StoreCtx.Provider value={{ data, update }}>
      <NavCtx.Provider value={{ view, go: v => nav.go(v) }}>
        <TimerCtx.Provider value={timerApi}>
          <div className="app">
            <UpdatePrompt />
            <TimerBar />
            <main className="main">{content}</main>
            <nav className="bottomnav">
              <button className={tab === 'home' ? 'active' : ''} onClick={() => nav.tab({ name: 'home' })}>
                <span className="navicon">
                  🏋️
                  <LevelsDot />
                </span>
                Train
              </button>
              <button className={tab === 'library' ? 'active' : ''} onClick={() => nav.tab({ name: 'exercises' })}>
                <span className="navicon">📚</span>Library
              </button>
              <button className={tab === 'history' ? 'active' : ''} onClick={() => nav.tab({ name: 'history' })}>
                <span className="navicon">🗓️</span>History
              </button>
              <button className={tab === 'progress' ? 'active' : ''} onClick={() => nav.tab({ name: 'progress' })}>
                <span className="navicon">📈</span>Progress
              </button>
              <button className={tab === 'settings' ? 'active' : ''} onClick={() => nav.tab({ name: 'settings' })}>
                <span className="navicon">⚙️</span>Settings
              </button>
            </nav>
          </div>
        </TimerCtx.Provider>
      </NavCtx.Provider>
    </StoreCtx.Provider>
  )
}
