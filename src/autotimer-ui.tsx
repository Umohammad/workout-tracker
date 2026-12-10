// The React side of the interval auto timer; the schedule maths is in
// autotimer.ts. (Not named autotimer.tsx: an import of "./autotimer" would
// then depend on which extension the resolver tries first.)

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AutoRun, AutoState, Cue, autoState, cueDue, decideTick, makeRun, runEnd, workEnd } from './autotimer'
import { buzz, primeAudio, tone } from './timer'
import './autotimer.css'

// ---------- one run at a time ----------
// Only one tile may run the auto timer. The claim lives in memory only — a
// reload, or the tile going away, ends the run — and other tiles read it to
// show their button as busy instead of starting a second run.

interface Claim {
  owner: string
  label: string
}
let claim: Claim | null = null
const subs = new Set<() => void>()
const setClaim = (c: Claim | null) => {
  claim = c
  subs.forEach(f => f())
}
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => subs.delete(f)
}
const releaseClaim = (owner: string) => {
  if (claim?.owner === owner) setClaim(null)
}

// ---------- cues ----------

function playCue(cue: Cue) {
  switch (cue) {
    case 'tick':
      tone(1050, 0.09, 0, 0.35)
      buzz(40)
      break
    case 'go':
      // Rising two-note call: unmistakably "start".
      tone(880, 0.12, 0, 0.5)
      tone(1320, 0.45, 0.13, 0.6)
      buzz(450)
      break
    case 'rest':
      // Falling and lower than "go", so it can't be mistaken for it.
      tone(523, 0.25, 0, 0.55, 'triangle')
      tone(392, 0.6, 0.24, 0.55, 'triangle')
      buzz([200, 100, 200])
      break
    case 'finish':
      ;[660, 880, 1100, 1320].forEach((f, i) => tone(f, i === 3 ? 0.7 : 0.16, i * 0.14, 0.5))
      buzz([150, 80, 150, 80, 500])
      break
  }
}

// ---------- the hook ----------

export interface AutoTimerOpts {
  owner: string // unique per tile
  label: string // shown on other tiles while this one runs
  logRound: (at: number) => void // log one finished round, done at `at`
  onBegin: () => void
  onFinish: (lateMs: number) => void // every round done (not on stop)
}

export interface AutoTimer {
  run: AutoRun | null
  state: AutoState | null
  logged: number
  busyWith: string | null // another tile's run, if any
  anyRunning: boolean // a run anywhere, this tile's included
  notice: string | null
  begin: (spec: { activeSec: number; restSec: number }, rounds: number) => void
  stop: () => void
  dismiss: () => void
}

export function useAutoTimer(opts: AutoTimerOpts): AutoTimer {
  const current = useSyncExternalStore(subscribe, () => claim)
  const [run, setRun] = useState<AutoRun | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [notice, setNotice] = useState<string | null>(null)
  // The run's own bookkeeping. It counts the rounds it has logged itself and
  // never reads them back from the circles, so a hand edit mid-run can't make
  // it skip or repeat a round.
  const runRef = useRef<AutoRun | null>(null)
  const logged = useRef(0)
  const lastBeat = useRef(0)
  const lastCue = useRef(0)
  const optsRef = useRef(opts)
  optsRef.current = opts
  const owner = useRef(opts.owner).current

  const end = (msg: string) => {
    runRef.current = null
    setRun(null)
    releaseClaim(owner)
    setNotice(msg)
  }

  const catchUp = (r: AutoRun, n: number) => {
    while (logged.current < n) {
      const k = logged.current++
      optsRef.current.logRound(workEnd(r, k))
    }
  }

  const step = (t: number) => {
    const r = runRef.current
    if (!r) return
    const d = decideTick(r, lastBeat.current, t)
    catchUp(r, d.completed)
    if (d.kind === 'stalled') {
      end(
        `Auto timer stopped because the app went to the background. ` +
          `${roundsText(logged.current, r.rounds)} logged.`
      )
      return
    }
    const cue = cueDue(r, lastCue.current, t)
    lastBeat.current = t
    lastCue.current = t
    if (d.kind === 'done') {
      // The flourish plays even if this tick ran a little late: it is the
      // only signal that the whole block is over.
      playCue('finish')
      end(`✓ ${roundsText(r.rounds, r.rounds)} logged. Rest timer started.`)
      optsRef.current.onFinish(t - runEnd(r))
      return
    }
    if (cue) playCue(cue)
    setNow(t)
  }
  const stepRef = useRef(step)
  stepRef.current = step

  // The ticking interval exists only while there is a run. Coming back to the
  // foreground ticks at once, so a frozen page is judged by the heartbeat rule
  // before anything else happens.
  useEffect(() => {
    if (!run) return
    const iv = window.setInterval(() => stepRef.current(Date.now()), 200)
    const onVis = () => {
      if (document.visibilityState !== 'visible') return
      // A notification, Siri or a short lock leaves WebKit's audio context
      // 'interrupted'; ask for it back before the next cue is due.
      primeAudio()
      stepRef.current(Date.now())
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.clearInterval(iv)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [run])

  // The tile going away (leaving the workout, removing the exercise) ends the
  // run. Finished rounds are already in the log.
  useEffect(
    () => () => {
      if (runRef.current) {
        runRef.current = null
        releaseClaim(owner)
      }
    },
    [owner]
  )

  const begin = (spec: { activeSec: number; restSec: number }, rounds: number) => {
    if (runRef.current || (claim && claim.owner !== owner)) return
    // Must run inside the tap: iOS only unlocks audio from a user gesture.
    primeAudio()
    const t = Date.now()
    const r = makeRun(spec, rounds, t)
    runRef.current = r
    logged.current = 0
    lastBeat.current = t
    lastCue.current = t
    setClaim({ owner, label: optsRef.current.label })
    setRun(r)
    setNow(t)
    setNotice(null)
    optsRef.current.onBegin()
    tone(660, 0.1, 0, 0.35)
    buzz(60)
  }

  const stop = () => {
    const r = runRef.current
    if (!r) return
    // A tap is a user gesture: the best moment to win audio back if it was lost.
    primeAudio()
    // Settle the clock first: a round whose work ended a moment ago is logged
    // (and a frozen page is still judged by the heartbeat rule).
    step(Date.now())
    if (!runRef.current) return
    end(`Stopped. ${roundsText(logged.current, r.rounds)} logged.`)
  }

  return {
    run,
    state: run ? autoState(run, now) : null,
    logged: logged.current,
    busyWith: current && current.owner !== owner ? current.label : null,
    anyRunning: current !== null,
    notice,
    begin,
    stop,
    dismiss: () => setNotice(null),
  }
}

function roundsText(n: number, of: number) {
  return `${n} of ${of} round${of === 1 ? '' : 's'}`
}

// ---------- UI ----------

const PHASE_WORDS = { ready: 'GET READY', work: 'WORK', rest: 'REST', done: 'DONE' } as const

function clock(ms: number) {
  const secs = Math.ceil(ms / 1000)
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
}

export function AutoTimerPanel({ timer, rounds }: { timer: AutoTimer; rounds: number }) {
  const st = timer.state
  if (!st) return null
  const pct = st.phaseMs > 0 ? Math.min(100, (1 - st.msLeft / st.phaseMs) * 100) : 100
  const roundText =
    st.phase === 'rest' || st.phase === 'ready'
      ? `Next: round ${st.round} of ${rounds}`
      : `Round ${st.round} of ${rounds}`
  return (
    <div className={'autotimer ' + st.phase} role="timer" aria-live="off">
      <div className="autotimer-top">
        <span className="autotimer-phase">{PHASE_WORDS[st.phase]}</span>
        <span className="autotimer-round">{roundText}</span>
      </div>
      <div className="autotimer-time">{clock(st.msLeft)}</div>
      <div className="autotimer-bar">
        <div style={{ width: pct + '%' }} />
      </div>
      <button className="autotimer-stop" onClick={timer.stop}>
        ■ Stop
      </button>
    </div>
  )
}

export function AutoTimerButton({
  timer,
  spec,
  rounds,
}: {
  timer: AutoTimer
  spec: { activeSec: number; restSec: number }
  rounds: number
}) {
  if (timer.busyWith) {
    return (
      <button className="autotimer-start" disabled>
        ⏱ Auto timer is running on {timer.busyWith}
        <span>Stop it there first</span>
      </button>
    )
  }
  return (
    <button className="autotimer-start" onClick={() => timer.begin(spec, rounds)}>
      ▶ Auto timer
      <span>
        {rounds} round{rounds === 1 ? '' : 's'} · {spec.activeSec}s work / {spec.restSec}s rest
      </span>
    </button>
  )
}

export function AutoTimerNotice({ timer }: { timer: AutoTimer }) {
  if (!timer.notice || timer.run) return null
  return (
    <div className="autotimer-notice">
      <span>{timer.notice}</span>
      <button onClick={timer.dismiss} aria-label="Dismiss">✕</button>
    </div>
  )
}
