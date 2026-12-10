import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { View, useNav } from '../nav'
import {
  EXERCISE_TYPE_LABELS,
  MUSCLE_COLORS,
  Exercise,
  ExerciseType,
  Goal,
  MUSCLE_GROUPS,
  MuscleGroup,
  PER_SIDE_DEFAULT,
  isPerSide,
  perSideChoice,
  supportsPerSide,
  goalLabel,
  uid,
} from '../types'
import { NumField } from '../components'
import { makeEntry } from '../sessions'
import { mergeExercise, mergeSummary, mergeTargets } from '../merge'

export default function ExerciseEditor({
  exerciseId,
  back,
  addToWorkoutId,
  addToSessionId,
}: {
  exerciseId: string | null
  back: View
  addToWorkoutId?: string
  addToSessionId?: string
}) {
  const { data, update } = useStore()
  const { go } = useNav()
  const existing = exerciseId ? data.exercises.find(e => e.id === exerciseId) : undefined
  const unit = data.settings.unit

  const [name, setName] = useState(existing?.name ?? '')
  const [type, setType] = useState<ExerciseType>(existing?.type ?? 'barbell')
  const [muscle, setMuscle] = useState<MuscleGroup>(existing?.muscleGroup ?? 'Chest')
  // New exercises start as 'barbell', which is never per-side; picking a type
  // below fills in that type's default.
  const [perSide, setPerSide] = useState(isPerSide(existing))
  const [goalKind, setGoalKind] = useState<'setsreps' | 'interval'>(existing?.goal.kind ?? 'setsreps')
  const [sets, setSets] = useState(existing?.goal.kind === 'setsreps' ? existing.goal.sets : 3)
  const [reps, setReps] = useState(existing?.goal.kind === 'setsreps' ? existing.goal.reps : 8)
  // Interval goals are stored as activeSec / restSec / intervals; on screen they
  // are a work time, a rest time and a number of sets, which is what the auto
  // timer in a workout runs.
  const [activeSec, setActiveSec] = useState(existing?.goal.kind === 'interval' ? existing.goal.activeSec : 60)
  const [restSec, setRestSec] = useState(existing?.goal.kind === 'interval' ? existing.goal.restSec : 60)
  const [intervals, setIntervals] = useState(existing?.goal.kind === 'interval' ? existing.goal.intervals : 3)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeSearch, setMergeSearch] = useState('')
  const mergeBox = useRef<HTMLDivElement>(null)
  // The picker opens below the fold on a phone: bring it into view once.
  useEffect(() => {
    if (mergeOpen) mergeBox.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [mergeOpen])

  // Switching type re-answers the per-side question with that type's default —
  // "Dumbbell" should mean two dumbbells without anyone having to think about it.
  const pickType = (t: ExerciseType) => {
    if (t === type) return
    setType(t)
    setPerSide(PER_SIDE_DEFAULT[t])
  }

  const save = () => {
    if (!name.trim()) {
      alert('Give the exercise a name first.')
      return
    }
    const goal: Goal =
      goalKind === 'setsreps'
        ? { kind: 'setsreps', sets: Math.max(1, sets), reps: Math.max(1, reps) }
        : { kind: 'interval', activeSec: Math.max(5, activeSec), restSec: Math.max(0, restSec), intervals: Math.max(1, intervals) }
    const ex: Exercise = { id: existing?.id ?? uid(), name: name.trim(), type, muscleGroup: muscle, goal }
    if (existing?.pinned) ex.pinned = true
    if (supportsPerSide(type)) ex.perSide = perSide
    update(d => {
      const exercises = existing ? d.exercises.map(e => (e.id === ex.id ? ex : e)) : [...d.exercises, ex]
      let workouts = d.workouts
      if (!existing && addToWorkoutId) {
        workouts = workouts.map(w =>
          w.id === addToWorkoutId ? { ...w, exerciseIds: [...w.exerciseIds, ex.id] } : w
        )
      }
      let sessions = d.sessions
      if (!existing && addToSessionId) {
        const entry = makeEntry({ ...d, exercises }, ex.id)
        if (entry) {
          sessions = sessions.map(s => (s.id === addToSessionId ? { ...s, entries: [...s.entries, entry] } : s))
        }
      }
      return { ...d, exercises, workouts, sessions }
    })
    go(back)
  }

  const del = () => {
    if (!existing) return
    if (!window.confirm(`Delete "${existing.name}"? It is removed from all workouts (logged history is kept).`)) return
    update(d => ({
      ...d,
      exercises: d.exercises.filter(e => e.id !== existing.id),
      workouts: d.workouts.map(w => ({ ...w, exerciseIds: w.exerciseIds.filter(id => id !== existing.id) })),
    }))
    go(back)
  }

  // For two library entries that turned out to be the same movement: this one's
  // history moves to the other and this one leaves the library.
  const mergeInto = (into: Exercise) => {
    if (!existing) return
    const m = mergeSummary(data, existing.id, into.id)
    const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
    const lines = [
      `Merge "${existing.name}" into "${into.name}"?`,
      '',
      m.sets > 0
        ? `${n(m.sets, 'logged set')} from ${n(m.sessions, 'workout')} will be counted as "${into.name}".`
        : `"${existing.name}" has no logged sets, so there is no history to move.`,
      ...(m.workouts > 0 ? [`${n(m.workouts, 'saved workout')} will use "${into.name}" instead.`] : []),
      ...(m.sidesDiffer
        ? [`Heads up: one of these logs weight per side and the other logs the total. The moved sets will be counted the way "${into.name}" counts.`]
        : []),
      `"${existing.name}" is then removed from the library. This cannot be undone.`,
    ]
    if (!window.confirm(lines.join('\n'))) return
    update(d => mergeExercise(d, existing.id, into.id))
    go(back)
  }
  const mergeChoices = existing
    ? mergeTargets(data, existing.id).filter(e => e.name.toLowerCase().includes(mergeSearch.trim().toLowerCase()))
    : []

  // Opened for an exercise that is no longer in the library (merged or deleted
  // since, e.g. a screen restored from history after a reload): say so rather
  // than showing a blank form that would save as a new exercise.
  if (exerciseId && !existing) {
    return (
      <div className="page">
        <header className="pagehead">
          <button className="backbtn" onClick={() => go(back)}>‹</button>
          <h1>Exercise not found</h1>
        </header>
        <p className="sub">It was merged or deleted.</p>
      </div>
    )
  }

  return (
    <div className="page">
      <header className="pagehead">
        <button className="backbtn" onClick={() => go(back)}>‹</button>
        <h1>{existing ? 'Edit Exercise' : 'New Exercise'}</h1>
      </header>

      <div className="card formcard">
        <label className="fieldlabel">Name</label>
        <input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Incline Bench Press" autoFocus={!existing} />

        <label className="fieldlabel">Type</label>
        <div className="choicegrid">
          {(Object.keys(EXERCISE_TYPE_LABELS) as ExerciseType[]).map(t => (
            <button key={t} className={'choice' + (type === t ? ' active' : '')} onClick={() => pickType(t)}>
              {EXERCISE_TYPE_LABELS[t]}
            </button>
          ))}
        </div>

        <label className="fieldlabel">Muscle group</label>
        <div className="choicegrid">
          {MUSCLE_GROUPS.map(m => (
            <button key={m} className={'choice' + (muscle === m ? ' active' : '')} onClick={() => setMuscle(m)}>
              {m}
            </button>
          ))}
        </div>

        {supportsPerSide(type) && (
          <>
            <label className="fieldlabel">{perSideChoice(type).label}</label>
            <div className="choicegrid two">
              <button className={'choice' + (perSide ? ' active' : '')} onClick={() => setPerSide(true)}>
                {perSideChoice(type).on}
              </button>
              <button className={'choice' + (!perSide ? ' active' : '')} onClick={() => setPerSide(false)}>
                {perSideChoice(type).off}
              </button>
            </div>
            <p className="sub">
              {perSide
                ? type === 'dumbbell'
                  ? `Volume counts double — a 30 ${unit} dumbbell in each hand moves 60 ${unit} every rep.`
                  : `Volume counts double — a 30 ${unit} set you repeat on the other arm moves 60 ${unit} every rep.`
                : type === 'dumbbell'
                  ? 'Volume counts the number as logged. Use this for one dumbbell held in both hands, like a goblet squat.'
                  : type === 'landmine'
                    ? 'Volume counts the number as logged. Use this for both hands on the sleeve, like a landmine squat or rotation.'
                    : 'Volume counts the number as logged. Use this for a stack you pull with both arms at once.'}
            </p>
          </>
        )}

        <label className="fieldlabel">Goal</label>
        <div className="choicegrid two">
          <button className={'choice' + (goalKind === 'setsreps' ? ' active' : '')} onClick={() => setGoalKind('setsreps')}>
            Sets × Reps
          </button>
          <button className={'choice' + (goalKind === 'interval' ? ' active' : '')} onClick={() => setGoalKind('interval')}>
            Timed intervals
          </button>
        </div>

        {goalKind === 'setsreps' ? (
          <div className="numrow">
            <NumField label="Sets" value={sets} onChange={setSets} min={1} />
            <NumField label="Reps" value={reps} onChange={setReps} min={1} />
          </div>
        ) : (
          <>
            <div className="numrow">
              <NumField label="Work (sec)" value={activeSec} onChange={setActiveSec} min={5} step={5} />
              <NumField label="Rest (sec)" value={restSec} onChange={setRestSec} min={0} step={5} />
              <NumField label="Sets" value={intervals} onChange={setIntervals} min={1} />
            </div>
            <p className="sub">
              {Math.max(1, intervals)} set{Math.max(1, intervals) === 1 ? '' : 's'} of {Math.max(5, activeSec)} s work, with{' '}
              {Math.max(0, restSec)} s rest between sets. In a workout, the ▶ Auto timer button counts you in for 5 s,
              then runs these work and rest times with beeps and ticks off each set as it ends.
            </p>
          </>
        )}
      </div>

      <button className="bigbtn finish" onClick={save}>Save</button>
      {existing && !mergeOpen && (
        <button className="linkbtn" onClick={() => setMergeOpen(true)}>Merge into another exercise…</button>
      )}
      {existing && mergeOpen && (
        <div className="card picker" ref={mergeBox}>
          <p className="sub">
            Pick the exercise to keep. Every set logged as "{existing.name}" moves to it, and "{existing.name}" is
            removed from the library.
          </p>
          <input autoFocus placeholder="Search exercises…" value={mergeSearch} onChange={e => setMergeSearch(e.target.value)} />
          <div className="pickerlist">
            {mergeChoices.map(e => (
              <button key={e.id} className="pickeritem stacked" onClick={() => mergeInto(e)}>
                <span>
                  <span className="pickergroup-dot" style={{ background: MUSCLE_COLORS[e.muscleGroup], display: 'inline-block', marginRight: 8 }} />
                  {e.name}
                </span>
                <span className="sub">
                  {e.muscleGroup} · {EXERCISE_TYPE_LABELS[e.type]} · {goalLabel(e.goal)}
                </span>
              </button>
            ))}
            {mergeChoices.length === 0 && (
              <p className="sub">
                {mergeSearch.trim() ? 'No matches.' : 'No other exercise is logged the same way (reps with reps, timed sets with timed sets).'}
              </p>
            )}
          </div>
          <div className="pickerfoot">
            <button className="linkbtn" onClick={() => { setMergeOpen(false); setMergeSearch('') }}>Cancel</button>
          </div>
        </div>
      )}
      {existing && <button className="linkbtn danger" onClick={del}>Delete exercise</button>}
    </div>
  )
}
