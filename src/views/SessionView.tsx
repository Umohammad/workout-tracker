import { Fragment, ReactNode, useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { useNav, type View } from '../nav'
import { TimerPresets, useTimer } from '../timer'
import { LoadStyle, calcPlates, loadStyleFor, nextWeight, plateColor, plateHeight, weightStepFor } from '../plates'
import {
  SetRow,
  addSetTo,
  autoWorkoutName,
  defaultChangeWeight,
  entryRatio,
  finishSession,
  formatDate,
  lastLogFor,
  logRep,
  makeEntry,
  pickerGroups,
  ratioColor,
  removeLastSetFrom,
  sessionTitle,
  setsSummary,
  weightChangeLabel,
  weightDir,
  type WeightDir,
} from '../sessions'
import { EXERCISE_TYPE_LABELS, MUSCLE_COLORS, PlateInv, Session, SessionEntry, goalLabel, sidesFor } from '../types'
import { FALLBACK_SPEC, fillNextRound, roundsToRun } from '../autotimer'
import { AutoTimerButton, AutoTimerNotice, AutoTimerPanel, useAutoTimer } from '../autotimer-ui'

// Keep the screen awake mid-workout (chalky hands shouldn't have to unlock a phone).
// Returns whether the lock is actually held right now: false when the browser
// has no wake lock, refused it, or released it (the platform drops it whenever
// the page is hidden) and it has not been re-acquired yet. The auto timer
// warns about screen lock when it is false, because a locked phone freezes
// the page and ends the run.
function useWakeLock(): boolean {
  const supported = typeof navigator !== 'undefined' && 'wakeLock' in navigator
  const [held, setHeld] = useState(supported)
  useEffect(() => {
    if (!supported) return
    let lock: any = null
    let gone = false
    const req = async () => {
      try {
        const l = await (navigator as any).wakeLock.request('screen')
        if (gone) {
          void l.release?.()
          return
        }
        lock = l
        setHeld(!l.released)
        l.addEventListener?.('release', () => {
          if (lock === l && !gone) setHeld(false)
        })
      } catch {
        if (!gone) setHeld(false)
      }
    }
    void req()
    const onVis = () => {
      if (document.visibilityState === 'visible' && (!lock || lock.released)) void req()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      gone = true
      document.removeEventListener('visibilitychange', onVis)
      try {
        lock?.release?.()
      } catch {}
    }
  }, [supported])
  return held
}

export default function SessionView({ sessionId }: { sessionId: string }) {
  const { data, update } = useStore()
  const { go } = useNav()
  // Only a clear decision to stop training stops the rest timer: Finish, Save &
  // continue later, Discard, Delete, Done editing, or this screen's ‹ button. A
  // bottom tab or the phone's back swipe is a peek (or an accident) and leaves
  // it running.
  const { stop: stopRest } = useTimer()
  const exitTo = (v: View) => {
    stopRest()
    go(v)
  }
  const wakeLockHeld = useWakeLock()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [search, setSearch] = useState('')
  const session = data.sessions.find(s => s.id === sessionId)
  if (!session) {
    return (
      <div className="page">
        <p className="sub">Session not found.</p>
      </div>
    )
  }

  const updateSession = (fn: (s: Session) => Session) =>
    update(d => ({ ...d, sessions: d.sessions.map(s => (s.id === sessionId ? fn(s) : s)) }))

  const anyLogged = session.entries.some(e => e.reps.some(r => r !== null))
  const editingPast = session.finished
  const isFreeform = session.workoutId === ''
  const backTo = editingPast ? ({ name: 'history' } as const) : ({ name: 'home' } as const)
  const title = sessionTitle(data, session)

  const groups = pickerGroups(data, session, search)

  const addExercise = (exId: string) => {
    const entry = makeEntry(data, exId)
    if (entry) update(d => ({
      ...d,
      sessions: d.sessions.map(s => (s.id === sessionId ? { ...s, entries: [...s.entries, entry] } : s)),
    }))
    setSearch('')
  }

  const finish = () => {
    if (!anyLogged) {
      if (window.confirm('Nothing logged — discard this workout?')) {
        update(d => ({ ...d, sessions: d.sessions.filter(s => s.id !== sessionId) }))
        exitTo({ name: 'home' })
      }
      return
    }
    update(d => ({ ...d, sessions: d.sessions.map(s => (s.id === sessionId ? finishSession(d, s) : s)) }))
    exitTo({ name: 'home' })
  }

  const discard = () => {
    if (window.confirm(`Discard this ${title} session? Everything logged today will be lost.`)) {
      update(d => ({ ...d, sessions: d.sessions.filter(s => s.id !== sessionId) }))
      exitTo({ name: 'home' })
    }
  }

  const deleteFromHistory = () => {
    if (window.confirm(`Delete this ${title} session from ${formatDate(session.date)}? This can't be undone.`)) {
      update(d => ({ ...d, sessions: d.sessions.filter(s => s.id !== sessionId) }))
      exitTo({ name: 'history' })
    }
  }

  return (
    <div className="page">
      <header className="pagehead">
        <button className="backbtn" onClick={() => exitTo(backTo)}>‹</button>
        <div>
          <h1>{title}</h1>
          <div className="sub">{formatDate(session.date)}{editingPast ? ' · finished' : ''}</div>
        </div>
      </header>

      {editingPast && (
        <div className="card editbanner">
          ✎ Editing a past workout — changes save automatically.
        </div>
      )}

      {!editingPast && <TimerPresets />}

      {session.coachName && (session.coachNote || !editingPast) && (
        <div className="card coachcard">
          <span className="coachtag">From {session.coachName}</span>
          {session.coachNote ? <p>{session.coachNote}</p> : <p className="sub">Targets below were set by your coach. Change anything you need to.</p>}
        </div>
      )}

      {isFreeform && !session.planId && !editingPast && (
        <div className="card formcard">
          <label className="fieldlabel">Session name</label>
          <input
            value={session.workoutName}
            onChange={e => updateSession(s => ({ ...s, workoutName: e.target.value }))}
            placeholder={autoWorkoutName(data, session) || 'Leave blank to name it after the muscles worked'}
          />
        </div>
      )}

      {session.entries.map((entry, i) => (
        <ExerciseTile key={entry.exerciseId + '-' + i} session={session} entry={entry} index={i} wakeLockHeld={wakeLockHeld} />
      ))}
      {session.entries.length === 0 && (
        <p className="sub">
          {isFreeform
            ? 'No exercises yet — tap ＋ Add Exercise below and log as you go.'
            : 'This workout has no exercises yet — add one below, or edit the Saved Workout.'}
        </p>
      )}

      {!pickerOpen && (
        <button className="bigbtn" onClick={() => setPickerOpen(true)}>＋ Add Exercise</button>
      )}
      {pickerOpen && (
        <div className="card picker">
          <input autoFocus placeholder="Search exercises…" value={search} onChange={e => setSearch(e.target.value)} />
          <div className="pickerlist">
            {groups.map(g => (
              <div key={g.group} className="pickergroup">
                <div className="pickergroup-head">
                  <span className="pickergroup-dot" style={{ background: MUSCLE_COLORS[g.group] ?? 'var(--dim)' }} />
                  <span>{g.group}</span>
                  {g.inSession && <span className="pickergroup-tag">in this workout</span>}
                </div>
                {g.exercises.map(e => (
                  <button key={e.id} className="pickeritem" onClick={() => addExercise(e.id)}>
                    <span>{e.pinned ? '★ ' : ''}{e.name}</span>
                    <span className="sub">
                      {EXERCISE_TYPE_LABELS[e.type]} · {goalLabel(e.goal)}
                    </span>
                  </button>
                ))}
              </div>
            ))}
            {groups.length === 0 && <p className="sub">No matches.</p>}
          </div>
          <div className="pickerfoot">
            <button
              className="linkbtn"
              onClick={() =>
                go({
                  name: 'editExercise',
                  exerciseId: null,
                  back: { name: 'session', sessionId },
                  addToSessionId: sessionId,
                })
              }
            >
              ＋ Create new exercise
            </button>
            <button className="linkbtn" onClick={() => setPickerOpen(false)}>Close</button>
          </div>
        </div>
      )}

      <div className="card notescard">
        <label className="fieldlabel">Notes</label>
        <textarea
          value={session.notes}
          onChange={e => updateSession(s => ({ ...s, notes: e.target.value }))}
          placeholder="How did it feel? PRs, form cues, aches…"
          rows={3}
        />
      </div>

      {editingPast ? (
        <>
          <button className="bigbtn finish" onClick={() => exitTo({ name: 'history' })}>✓ Done editing</button>
          <button className="linkbtn danger" onClick={deleteFromHistory}>Delete this workout from history</button>
        </>
      ) : (
        <>
          <button className="bigbtn finish" onClick={finish}>✓ Finish Workout</button>
          <button className="bigbtn" onClick={() => exitTo({ name: 'home' })}>💾 Save & continue later</button>
          <button className="linkbtn danger" onClick={discard}>Discard this workout</button>
        </>
      )}
    </div>
  )
}

function ExerciseTile({
  session,
  entry,
  index,
  wakeLockHeld,
}: {
  session: Session
  entry: SessionEntry
  index: number
  wakeLockHeld: boolean
}) {
  const { data, update } = useStore()
  const { start, stop: stopRest } = useTimer()
  const s = data.settings
  const ex = data.exercises.find(e => e.id === entry.exerciseId)
  const isBarType = ex?.type === 'barbell' || ex?.type === 'ezbar'
  const loadStyle = loadStyleFor(ex?.type)
  const barW = ex?.type === 'ezbar' ? s.ezBarWeight : s.barWeight
  const last = lastLogFor(data, entry.exerciseId, session.id)
  const interval = entry.goalKind === 'interval'
  // Older entries were logged before the spec was snapshotted onto them: fall
  // back to the exercise's interval goal as it is now, then to 60 / 60 × 3.
  const spec =
    entry.intervalSpec ??
    (ex?.goal.kind === 'interval'
      ? { activeSec: ex.goal.activeSec, restSec: ex.goal.restSec, intervals: ex.goal.intervals }
      : FALLBACK_SPEC)
  const perSide = sidesFor(ex) === 2

  const updEntry = (fn: (e: SessionEntry) => SessionEntry) =>
    update(d => ({
      ...d,
      sessions: d.sessions.map(ss =>
        ss.id !== session.id ? ss : { ...ss, entries: ss.entries.map((en, i) => (i === index ? fn(en) : en)) }
      ),
    }))

  const step = weightStepFor(ex?.type, s.weightStep)
  const minW = isBarType ? barW : 0
  const drops = entry.drops ?? []
  // The weight a change is measured from: the row right before it.
  const prevWeight = (k: number) => (k === 0 ? entry.weight : drops[k - 1].weight)

  // Segment -1 is the main sets; 0, 1, … are the drops in order.
  type Seg = number
  const segReps = (seg: Seg) => (seg < 0 ? entry.reps : drops[seg]?.reps ?? [])
  const updSeg = (seg: Seg, fn: (d: SetRow) => SetRow) =>
    updEntry(en => {
      if (seg < 0) {
        // The row's own fields are replaced wholesale, so a row that comes back
        // without setTimes really loses them.
        const { setTimes, ...rest } = en
        return { ...rest, ...fn({ weight: en.weight, reps: en.reps, ...(setTimes ? { setTimes } : {}) }) }
      }
      return { ...en, drops: (en.drops ?? []).map((d, k) => (k === seg ? fn(d) : d)) }
    })
  // Every change to a circle goes through here, so every set gets its time.
  // `at` is when the set was done; it defaults to now. Sets filled in while
  // editing a finished workout are not happening now, so they get no time.
  const setRep = (seg: Seg, i: number, next: number | null, at: number = Date.now()) =>
    updSeg(seg, d => logRep(d, i, next, session.finished ? null : at))

  // The auto timer logs each round as its work interval ends, at the time it
  // was scheduled to end. It goes through updSeg (not tap), so it never starts
  // the rest timer for a round; the rest timer only starts once the whole block
  // is done, for the rest before the next exercise.
  const auto = useAutoTimer({
    owner: `${session.id}:${index}`,
    label: ex?.name ?? 'another exercise',
    logRound: at => updSeg(-1, d => fillNextRound(d, at)),
    onBegin: () => stopRest(),
    onFinish: lateMs => {
      const left = Math.round(spec.restSec - lateMs / 1000)
      if (spec.restSec > 0 && left > 0) start(left)
    },
  })
  const autoRunning = auto.run !== null
  // While the timer runs, this tile's circles and ＋ / − / drop are inert. The
  // run fills "the first empty circle", so a habit tap (or a dumbbell bumping
  // the screen) would shift rounds into the wrong circle or clear one the
  // timer just logged. They stay on screen, dimmed, so nothing jumps.
  const locked = autoRunning

  const bumpWeight = (seg: Seg, dir: 1 | -1) =>
    updSeg(seg, d => ({ ...d, weight: nextWeight(d.weight, dir, step, minW) }))

  const tap = (seg: Seg, i: number) => {
    if (locked) return
    const v = segReps(seg)[i]
    let next: number | null
    if (v === null) next = interval ? 1 : entry.targetReps
    else if (v === 0) next = null
    else next = interval ? null : v - 1
    setRep(seg, i, next)
    // Mid-run the auto timer is already timing the rest; a hand tick must not
    // put a second timer on screen.
    if (v === null && !autoRunning) start(interval ? Math.max(5, spec.restSec) : s.defaultTimerSec)
  }

  const longPress = (seg: Seg, i: number) => {
    if (locked) return
    if (interval) {
      tap(seg, i)
      return
    }
    const v = segReps(seg)[i]
    setRep(seg, i, v === null ? entry.targetReps + 1 : v + 1)
    if (v === null) start(s.defaultTimerSec)
  }

  const addSet = (seg: Seg) => {
    if (!locked) updSeg(seg, addSetTo)
  }
  // Main sets keep their target count; a drop keeps at least one circle (✕
  // removes the whole drop).
  const floorOf = (seg: Seg) => (seg < 0 ? entry.targetSets : 1)
  const removeSet = (seg: Seg) =>
    updSeg(seg, d =>
      d.reps.length > floorOf(seg) && d.reps[d.reps.length - 1] === null ? removeLastSetFrom(d) : d
    )

  const addDrop = () => {
    if (locked) return
    updEntry(en => {
      const ds = en.drops ?? []
      const from = ds.length ? ds[ds.length - 1].weight : en.weight
      const weight = defaultChangeWeight(from, last?.drops?.[ds.length]?.weight)
      return { ...en, drops: [...ds, { weight, reps: [null] }] }
    })
  }
  const removeDrop = (k: number) =>
    updEntry(en => {
      const ds = (en.drops ?? []).filter((_, j) => j !== k)
      const { drops: _old, ...rest } = en
      return ds.length ? { ...rest, drops: ds } : rest
    })

  // ＋ and − at the end of the row work on whatever comes last: the main sets,
  // or the newest drop. Taking the last empty circle off a drop removes it.
  const lastSeg: Seg = drops.length - 1
  const lastReps = segReps(lastSeg)
  const lastEmpty = lastReps.length > 0 && lastReps[lastReps.length - 1] === null
  const canRemoveLast = lastEmpty && (lastSeg >= 0 || lastReps.length > entry.targetSets)
  const removeLast = () => {
    if (locked) return
    if (lastSeg >= 0 && lastReps.length === 1) removeDrop(lastSeg)
    else removeSet(lastSeg)
  }
  const ratio = entryRatio(entry)
  const logged = entry.reps.some(r => r !== null)

  const removeEntry = () =>
    update(d => ({
      ...d,
      sessions: d.sessions.map(ss =>
        ss.id !== session.id ? ss : { ...ss, entries: ss.entries.filter((_, j) => j !== index) }
      ),
    }))

  return (
    <div className="card extile">
      <div className="extile-head">
        <div>
          <strong>{ex?.name ?? 'Unknown exercise'}</strong>
          <div className="sub">
            {ex ? EXERCISE_TYPE_LABELS[ex.type] : ''} · {ex?.muscleGroup} ·{' '}
            {interval
              ? `${spec.intervals} × ${spec.activeSec}s on / ${spec.restSec}s off`
              : `${entry.targetSets}×${entry.targetReps}`}
          </div>
        </div>
        {/* Tiles are keyed by position, so removing an earlier one would remount
            (and so end) a running timer further down: no ✕ anywhere mid-run. */}
        {logged ? (
          <span className="pct" style={{ color: ratioColor(ratio) }}>
            {Math.round(ratio * 100)}%
          </span>
        ) : auto.anyRunning ? null : (
          <button className="iconbtn danger" onClick={removeEntry} aria-label="Remove exercise from this session">✕</button>
        )}
      </div>

      {entry.coachNote && <div className="coachcue">💬 {entry.coachNote}</div>}

      {last && (
        <div className="lastlog">
          Last:{setsSummary(last, w => (w > 0 ? `${w} ${s.unit}${perSide ? '/side' : ''}` : ''))}{' '}
          <span className="sub">({formatDate(last.date)})</span>
        </div>
      )}

      <div className="weightrow">
        <button className="stepbtn" onClick={() => bumpWeight(-1, -1)} aria-label={`Decrease weight by ${step} ${s.unit}`}>−</button>
        <div className="weightval">
          <span className="weightnum">{entry.weight}</span>
          <span className="weightunit">
            {s.unit}
            {ex?.type === 'calisthenics' ? ' added' : ''}
            {perSide ? ' per side' : ''} · ±{step}
          </span>
        </div>
        <button className="stepbtn" onClick={() => bumpWeight(-1, 1)} aria-label={`Increase weight by ${step} ${s.unit}`}>＋</button>
      </div>

      {loadStyle && drops.length === 0 && (
        <PlateCalc total={entry.weight} bar={isBarType ? barW : 0} load={loadStyle} plates={s.plates} unit={s.unit} />
      )}

      {/* With drops, each drop's weight (and every weight's plates) sit side by
          side in one strip; the circles below stay one continuous row. */}
      {drops.length > 0 && (
        <div className="segstrip">
          {loadStyle && (
            <SegCard title="Main" weight={entry.weight} unit={s.unit}>
              <PlateCalc compact total={entry.weight} bar={isBarType ? barW : 0} load={loadStyle} plates={s.plates} unit={s.unit} />
            </SegCard>
          )}
          {drops.map((d, k) => (
            <SegCard
              key={k}
              dir={weightDir(prevWeight(k), d.weight)}
              title={weightChangeLabel(prevWeight(k), d.weight)}
              name={`weight change ${k + 1}`}
              weight={d.weight}
              unit={s.unit}
              onBump={dir => bumpWeight(k, dir)}
              onRemove={d.reps.every(r => r === null) ? () => removeDrop(k) : undefined}
            >
              {loadStyle && (
                <PlateCalc compact total={d.weight} bar={isBarType ? barW : 0} load={loadStyle} plates={s.plates} unit={s.unit} />
              )}
            </SegCard>
          ))}
        </div>
      )}

      {interval && !session.finished && (
        <>
          {autoRunning ? (
            <AutoTimerPanel timer={auto} rounds={auto.run!.rounds} />
          ) : (
            <AutoTimerButton timer={auto} spec={spec} rounds={roundsToRun(entry.reps, spec.intervals)} />
          )}
          <AutoTimerNotice timer={auto} />
          {!autoRunning && !auto.busyWith && (
            <>
              <div className="autotimer-hint">Cues are sounds: turn media volume up and, on iPhone, the silent switch off.</div>
              {!wakeLockHeld && (
                <div className="autotimer-hint warn">
                  This phone may lock its screen mid-timer; set auto-lock to Never or keep the screen awake.
                </div>
              )}
            </>
          )}
        </>
      )}

      <div className={'circles' + (locked ? ' autotimer-locked' : '')} aria-disabled={locked || undefined}>
        {[-1, ...drops.map((_, k) => k)].map(seg => (
          <Fragment key={seg}>
            {seg >= 0 && (
              <span
                className={'dropdiv ' + weightDir(prevWeight(seg), drops[seg].weight)}
                role="separator"
                aria-label={`Weight change ${seg + 1}: ${drops[seg].weight} ${s.unit}`}
              />
            )}
            {segReps(seg).map((v, i) => {
              const target = interval ? 1 : entry.targetReps
              const empty = v === null
              const over = v !== null && v > target
              const label = empty
                ? interval
                  ? String(i + 1)
                  : String(entry.targetReps)
                : interval
                  ? '✓'
                  : String(v)
              const bg = empty ? undefined : ratioColor(v! / target)
              return (
                <RepCircle
                  key={i}
                  label={label}
                  empty={empty}
                  over={over}
                  dir={seg >= 0 ? weightDir(prevWeight(seg), drops[seg].weight) : undefined}
                  bg={bg}
                  onTap={() => tap(seg, i)}
                  onLongPress={() => longPress(seg, i)}
                />
              )
            })}
          </Fragment>
        ))}
        <button
          className="repcircle addset"
          onClick={() => addSet(lastSeg)}
          aria-label={lastSeg >= 0 ? `Add another set at weight change ${lastSeg + 1}` : 'Add an extra set'}
        >
          ＋
        </button>
        {!interval && (
          <button className="repcircle adddrop" onClick={addDrop} aria-label="Continue at a different weight">
            <span>⇅</span>
            <span className="adddrop-text">weight</span>
          </button>
        )}
        {canRemoveLast && (
          <button className="repcircle removeset" onClick={removeLast} aria-label="Remove the last empty set">−</button>
        )}
      </div>
      <div className="circleshint">
        {interval
          ? session.finished
            ? 'tap a circle = mark or clear a round · ＋ / − = add or remove a round'
            : 'Auto timer: 5 s to get set, then work and rest with beeps, ticking a circle as each round ends (circles are locked while it runs) · tap a circle = mark or clear a round by hand · ＋ / − = add or remove a round'
          : 'tap = log set · tap again = −1 rep · hold = +1 rep · ⇅ = keep going at a different weight, heavier or lighter'}
      </div>
    </div>
  )
}

function RepCircle({
  label,
  empty,
  over,
  dir,
  bg,
  onTap,
  onLongPress,
}: {
  label: string
  empty: boolean
  over: boolean
  dir?: WeightDir
  bg?: string
  onTap: () => void
  onLongPress: () => void
}) {
  const t = useRef<number | null>(null)
  const firedLong = useRef(false)

  const clear = () => {
    if (t.current !== null) {
      clearTimeout(t.current)
      t.current = null
    }
  }
  const down = (e: React.PointerEvent) => {
    e.preventDefault()
    firedLong.current = false
    clear()
    t.current = window.setTimeout(() => {
      firedLong.current = true
      onLongPress()
      try {
        navigator.vibrate?.(40)
      } catch {}
    }, 450)
  }
  const up = () => {
    clear()
    if (!firedLong.current) onTap()
    firedLong.current = false
  }
  const cancel = () => {
    clear()
    firedLong.current = true
  }

  return (
    <button
      className={'repcircle' + (empty ? ' empty' : ' filled') + (over ? ' over' : '') + (dir ? ' drop ' + dir : '')}
      style={empty ? undefined : { background: bg }}
      onPointerDown={down}
      onPointerUp={up}
      onPointerCancel={cancel}
      onPointerLeave={cancel}
      onContextMenu={e => e.preventDefault()}
    >
      {label}
    </button>
  )
}

// One weight in the strip: its heading, its weight (with − / ＋ for a weight
// change), and, for plate-loaded exercises, the plates.
function SegCard({
  title,
  name,
  weight,
  unit,
  dir,
  onBump,
  onRemove,
  children,
}: {
  title: string
  name?: string // spoken name, when the heading is just a delta
  weight: number
  unit: string
  dir?: WeightDir
  onBump?: (dir: 1 | -1) => void
  onRemove?: () => void
  children?: ReactNode
}) {
  return (
    <div className={'segcard' + (dir ? ' drop ' + dir : '')}>
      <div className="segcard-head">
        <span>{title}</span>
        {onRemove && (
          <button className="segcard-x" onClick={onRemove} aria-label={`Remove ${name ?? title.toLowerCase()}`}>✕</button>
        )}
      </div>
      <div className="segcard-weight">
        {onBump && (
          <button className="segbtn" onClick={() => onBump(-1)} aria-label={`Decrease ${name ?? title.toLowerCase()} weight`}>−</button>
        )}
        {/* the unit is on the main weight row; leaving it off keeps three cards on a phone */}
        <strong aria-label={`${weight} ${unit}`}>{weight}</strong>
        {onBump && (
          <button className="segbtn" onClick={() => onBump(1)} aria-label={`Increase ${name ?? title.toLowerCase()} weight`}>＋</button>
        )}
      </div>
      {children}
    </div>
  )
}

const LOAD_TEXT: Record<LoadStyle, { label: string; empty: (bar: number, unit: string) => string }> = {
  bar: { label: 'Per side', empty: (bar, unit) => `empty bar (${bar} ${unit})` },
  sleeve: { label: 'On the sleeve', empty: () => 'nothing loaded' },
  pin: { label: 'On the pin', empty: () => 'nothing loaded' },
}

function PlateCalc({
  total,
  bar,
  load,
  plates,
  unit,
  compact = false,
}: {
  total: number
  bar: number
  load: LoadStyle
  plates: PlateInv[]
  unit: string
  compact?: boolean
}) {
  const res = calcPlates(total, bar, plates, load === 'bar' ? 2 : 1)
  const text = LOAD_TEXT[load]
  const darkText = (w: number) => (w >= 10 && w < 25) || (w >= 35 && w < 45)
  const scale = compact ? 0.65 : 1
  if (compact) {
    return (
      <div className="platecalc compact">
        <div className="platecalc-visual">
          <div className="barstub" />
          {res.side.map((w, i) => (
            <div
              key={i}
              className="plate"
              style={{ background: plateColor(w), height: plateHeight(w) * scale, color: darkText(w) ? '#10131a' : '#fff' }}
            >
              {w}
            </div>
          ))}
        </div>
        <div className="platecalc-text">
          {res.side.length > 0 ? res.side.join(' + ') : text.empty(bar, unit)}
          {!res.exact && <span className="warn"> · ≈{res.achieved}</span>}
        </div>
      </div>
    )
  }
  return (
    <div className="platecalc">
      <div className="platecalc-visual">
        <div className="barstub" />
        {res.side.map((w, i) => (
          <div
            key={i}
            className="plate"
            style={{ background: plateColor(w), height: plateHeight(w), color: darkText(w) ? '#10131a' : '#fff' }}
          >
            {w}
          </div>
        ))}
        {res.side.length === 0 && <span className="platecalc-empty">{text.empty(bar, unit)}</span>}
      </div>
      <div className="platecalc-text">
        {res.side.length > 0 && (
          <>
            {text.label}: <strong>{res.side.join(' + ')}</strong>
          </>
        )}
        {!res.exact && (
          <span className="warn">
            {' '}
            · closest with your plates: {res.achieved} {unit}
          </span>
        )}
      </div>
    </div>
  )
}
