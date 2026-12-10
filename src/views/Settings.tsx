import { useEffect, useRef, useState } from 'react'
import { createCoachLink, refreshCoach, revokeCoachLink, setOpenLinks, useCoachState } from '../coach'
import type { CoachInfo, CoachScope } from '../../api/_lib/plans.js'
import { useStore } from '../store'
import { AppData, Settings, todayStr } from '../types'
import { defaultSettings, demoData, seedData } from '../seed'
import { NumField } from '../components'
import { ensureNotifyPermission, timerDone } from '../timer'
import { freshProgressUrl, newSyncKey, progressUrl, pushNow, setSyncKey, useSyncState } from '../sync'
import { buildReport, DEFAULT_SESSIONS, DEFAULT_WEEKS } from '../../api/_lib/report.js'
import { renderMarkdown } from '../../api/_lib/markdown.js'
import { LEVEL_MUSCLES, muscleLevelsV1 } from '../../api/_lib/levels.js'
import { muscleLevelsV2 } from '../../api/_lib/levels-v2.js'

export default function SettingsView() {
  const { data, update } = useStore()
  const s = data.settings
  const fileRef = useRef<HTMLInputElement>(null)
  const [notifState, setNotifState] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  )

  const upd = (patch: Partial<Settings>) => update(d => ({ ...d, settings: { ...d.settings, ...patch } }))

  const setPlate = (i: number, patch: Partial<{ weight: number; pairs: number }>) =>
    upd({ plates: s.plates.map((p, j) => (j === i ? { ...p, ...patch } : p)) })
  const addPlate = () => upd({ plates: [...s.plates, { weight: 10, pairs: 1 }] })
  const rmPlate = (i: number) => upd({ plates: s.plates.filter((_, j) => j !== i) })

  const exportData = () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `workout-backup-${todayStr()}.json`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const importData = (file: File) => {
    const reader = new FileReader()
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result)) as AppData
        if (!Array.isArray(parsed.exercises) || !Array.isArray(parsed.workouts) || !Array.isArray(parsed.sessions)) {
          throw new Error('bad shape')
        }
        parsed.settings = { ...defaultSettings(), ...parsed.settings }
        if (!window.confirm('Replace ALL current data with this backup?')) return
        update(() => parsed)
        alert('Backup restored ✓')
      } catch {
        alert("That file doesn't look like a valid backup.")
      }
    }
    reader.readAsText(file)
  }

  const requestNotif = async () => {
    await ensureNotifyPermission()
    if (typeof Notification !== 'undefined') setNotifState(Notification.permission)
  }

  const resetAll = () => {
    if (window.confirm('Reset EVERYTHING? All workouts, history and settings will be wiped.')) {
      update(() => seedData())
    }
  }

  const loadDemo = () => {
    if (window.confirm('Load demo data? This REPLACES all current data with 8 weeks of sample training history.')) {
      update(() => demoData())
      alert('Demo data loaded ✓ — check the Progress and History tabs.')
    }
  }

  return (
    <div className="page">
      <header className="pagehead">
        <h1>Settings</h1>
      </header>

      <h2 className="sectionhead">Equipment</h2>
      <div className="card formcard">
        <div className="numrow">
          <NumField label={`Barbell (${s.unit})`} value={s.barWeight} onChange={v => upd({ barWeight: v })} min={0} step={5} />
          <NumField label={`EZ bar (${s.unit})`} value={s.ezBarWeight} onChange={v => upd({ ezBarWeight: v })} min={0} step={5} />
        </div>
        <div className="numrow">
          <NumField label={`Weight step (${s.unit})`} value={s.weightStep} onChange={v => upd({ weightStep: v })} min={0.5} step={2.5} />
        </div>
        <p className="sub">
          Barbell and EZ bar move in full steps ({s.weightStep} {s.unit}) since plates load in pairs. Dumbbells,
          cables and added weight move in half steps ({s.weightStep / 2} {s.unit}).
        </p>
        <label className="fieldlabel">Unit</label>
        <div className="choicegrid two">
          <button className={'choice' + (s.unit === 'lb' ? ' active' : '')} onClick={() => upd({ unit: 'lb' })}>lb</button>
          <button className={'choice' + (s.unit === 'kg' ? ' active' : '')} onClick={() => upd({ unit: 'kg' })}>kg</button>
        </div>
      </div>

      <h2 className="sectionhead">My plates (pairs you own)</h2>
      <div className="card formcard">
        {s.plates.map((p, i) => (
          <div key={i} className="platerow">
            <NumField label={`Plate ${s.unit}`} value={p.weight} onChange={v => setPlate(i, { weight: v })} min={0.25} step={2.5} />
            <NumField label="Pairs" value={p.pairs} onChange={v => setPlate(i, { pairs: v })} min={0} step={1} />
            <button className="iconbtn danger" onClick={() => rmPlate(i)} aria-label="Remove plate size">✕</button>
          </div>
        ))}
        <button className="linkbtn" onClick={addPlate}>＋ Add plate size</button>
      </div>

      <h2 className="sectionhead">Rest timer</h2>
      <div className="card formcard">
        <div className="numrow">
          <NumField label="Default (seconds)" value={s.defaultTimerSec} onChange={v => upd({ defaultTimerSec: v })} min={15} step={15} />
        </div>
        <label className="fieldlabel">Notifications</label>
        {notifState === 'granted' ? (
          <p className="sub">✓ Enabled — you'll get a buzz + beep + notification when rest is over.</p>
        ) : notifState === 'denied' ? (
          <p className="sub">Blocked — enable notifications for this site in Android's app settings.</p>
        ) : (
          <button className="bigbtn" onClick={requestNotif}>Enable notifications</button>
        )}
        <button className="linkbtn" onClick={() => timerDone(Date.now())}>Test sound & buzz</button>
      </div>

      <MuscleLevelSettings data={data} upd={upd} />
      <AiAccess data={data} />

      <h2 className="sectionhead">Data</h2>
      <div className="card formcard">
        <p className="sub">
          All data lives on this device. Export a backup once in a while (it downloads a JSON file you can re-import
          on any device).
        </p>
        <button className="bigbtn" onClick={exportData}>⬇ Export backup</button>
        <button className="bigbtn" onClick={() => fileRef.current?.click()}>⬆ Import backup</button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={e => {
            const f = e.target.files?.[0]
            if (f) importData(f)
            e.target.value = ''
          }}
        />
        <button className="linkbtn" onClick={loadDemo}>Load demo data (8 weeks of sample history)</button>
        <button className="linkbtn danger" onClick={resetAll}>Reset all data</button>
      </div>

      <h2 className="sectionhead">Install on your phone</h2>
      <div className="card">
        <p className="sub">
          <strong>Android:</strong> Chrome → ⋮ menu → <strong>Add to Home screen</strong> → Install.<br />
          <strong>iPhone:</strong> Safari → Share → <strong>Add to Home Screen</strong>.<br />
          It becomes a full-screen app with its own icon and works offline. When a new version ships you'll see an
          “update available” banner at the top — tap it to load the latest.
        </p>
      </div>
    </div>
  )
}

function ago(t: number): string {
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(t).toLocaleDateString()
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text)
    alert(`${what} copied ✓`)
  } catch {
    window.prompt(`Copy the ${what.toLowerCase()}:`, text)
  }
}

function AiAccess({ data }: { data: AppData }) {
  const sync = useSyncState()
  const [draft, setDraft] = useState('')
  const [haveKey, setHaveKey] = useState(false)
  const url = progressUrl()
  // Built at tap time so every copied link is new to the AI's fetch cache.
  const prompt = () =>
    `My workout log is at ${freshProgressUrl()} — it is live, so fetch it now rather than using any earlier copy. ` +
    `Read the "What this is and how to read it" section, then answer: how's my progress?`

  // Same report the link serves, built on the phone, for assistants that
  // won't open links. Pasting it works everywhere, with or without sync.
  const copyReport = () => {
    const report = buildReport(data, {
      now: new Date(),
      syncedAt: null,
      baseUrl: location.origin,
      weeks: DEFAULT_WEEKS,
      sessions: DEFAULT_SESSIONS,
    })
    void copy(
      "Here is my workout log. Read the \"What this is and how to read it\" section first, then answer: how's my progress?\n\n" +
        renderMarkdown(report),
      'Report'
    )
  }

  const turnOn = (key: string) => {
    setSyncKey(key)
    setDraft('')
    setHaveKey(false)
    void pushNow(data, { force: true })
  }

  return (
    <>
      <h2 className="sectionhead">AI access</h2>
      <div className="card formcard">
        <p className="sub">
          Keeps a copy of your log on this app's server so any AI assistant (ChatGPT, Gemini, Claude) can read it
          from one link and answer “how's my progress?”. <strong>Anyone with the link can read it</strong>, unless
          you turn off open links under Coaches below. It holds your workouts and settings, nothing else. Only this
          phone can change your log.
        </p>
        <button className="bigbtn" onClick={copyReport}>📋 Copy report for AI</button>
        <p className="sub">
          Works with any assistant, even ones that won't open links: paste it into the chat and ask away. No sync needed.
        </p>
        {!sync.key ? (
          haveKey ? (
            <>
              <label className="fieldlabel">Sync key</label>
              <input
                type="password"
                autoComplete="off"
                placeholder="Paste the key from your old device"
                value={draft}
                onChange={e => setDraft(e.target.value)}
              />
              <button className="bigbtn" onClick={() => turnOn(draft.trim())} disabled={draft.trim().length < 16}>
                Turn on sync
              </button>
              <button className="linkbtn" onClick={() => setHaveKey(false)}>Cancel</button>
            </>
          ) : (
            <>
              <button className="bigbtn" onClick={() => turnOn(newSyncKey())}>Turn on sync</button>
              <button className="linkbtn" onClick={() => setHaveKey(true)}>Moving from another device? Use its key</button>
            </>
          )
        ) : (
          <>
            <p className="sub">
              {sync.busy
                ? 'Syncing…'
                : sync.lastError
                  ? `⚠ ${sync.lastError}`
                  : sync.lastSyncedAt
                    ? `✓ Synced ${ago(sync.lastSyncedAt)} — updates automatically as you log.`
                    : 'Not synced yet.'}
            </p>
            <label className="fieldlabel">Live connection (recommended)</label>
            <p className="sub">
              A link relies on the AI's web browsing, which can answer from an old stored copy. A connector is a tool the AI
              calls directly, so it reads your live log on every question.
            </p>
            <p className="sub">
              <strong>Claude or ChatGPT connector</strong> (MCP, no authentication): <code>{location.origin}/api/mcp</code>
            </p>
            <button className="bigbtn" onClick={() => void copy(location.origin + '/api/mcp', 'Connector URL')}>
              🔌 Copy connector URL
            </button>
            <p className="sub">
              <strong>ChatGPT Custom GPT</strong> → Configure → Actions → Import from URL: <code>{location.origin}/openapi.json</code>
            </p>
            <button className="linkbtn" onClick={() => void copy(location.origin + '/openapi.json', 'Actions schema URL')}>
              Copy Custom GPT schema URL
            </button>
            <label className="fieldlabel">Link for your AI</label>
            <p className="sub"><code>{url}</code></p>
            <button className="bigbtn" onClick={() => void copy(prompt(), 'AI prompt')}>
              🔗 Copy link prompt for your AI
            </button>
            <button className="linkbtn" onClick={() => void copy(freshProgressUrl(), 'Link')}>Copy link only</button>
            <button className="linkbtn" onClick={() => void pushNow(data, { force: true })} disabled={sync.busy}>
              Sync now
            </button>
            <button className="linkbtn" onClick={() => void copy(sync.key, 'Sync key')}>
              Copy sync key (needed to sync from a new phone)
            </button>
            <button
              className="linkbtn danger"
              onClick={() => {
                if (window.confirm('Stop syncing from this device? The last uploaded copy stays readable at the link. Copy your sync key first if you want to turn it back on later.')) {
                  setSyncKey('')
                }
              }}
            >
              Turn off sync
            </button>
          </>
        )}
      </div>
      {sync.key && <Coaches />}
    </>
  )
}

// Coach links: one private connector URL per AI assistant, made and revoked
// here. The URL is the credential, so it is shown once, when it is made.
function Coaches() {
  const coach = useCoachState()
  const [name, setName] = useState('')
  const [scope, setScope] = useState<CoachScope>('plan')
  const [made, setMade] = useState<{ name: string; url: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => void refreshCoach({ force: true }), [])

  const run = async (fn: () => Promise<void>) => {
    setWorking(true)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach the server.')
    } finally {
      setWorking(false)
    }
  }

  const create = () =>
    run(async () => {
      const url = await createCoachLink(name.trim(), scope)
      setMade({ name: name.trim(), url })
      setName('')
    })

  const revoke = (c: CoachInfo) => {
    if (window.confirm(`Revoke ${c.name}'s link? That assistant loses access at once. Workouts it already queued stay in your queue.`)) {
      void run(() => revokeCoachLink(c.id))
    }
  }

  const toggleOpen = () => {
    const turnOff = coach.publicRead
    if (
      turnOff &&
      !window.confirm(
        'Turn off open links? The connector URL without a coach link, the progress link and the Custom GPT action will all be refused. Coach links keep working.'
      )
    ) {
      return
    }
    void run(() => setOpenLinks(!turnOff))
  }

  return (
    <>
      <h2 className="sectionhead">Coaches</h2>
      <div className="card formcard">
        <p className="sub">
          A coach is an AI assistant with its own private link. It can read your log and, if you allow it, queue
          workouts that appear on your Train screen with the targets filled in. <strong>A coach can never change or
          delete anything you have logged.</strong>
        </p>
        {coach.coaches.map(c => (
          <div key={c.id} className="coachrow">
            <div>
              <strong>{c.name}</strong>
              <div className="sub">
                {c.scope === 'plan' ? 'Reads your log · queues workouts' : 'Reads your log'} · added {new Date(c.createdAt).toLocaleDateString()}
              </div>
            </div>
            <button className="linkbtn danger" onClick={() => revoke(c)} disabled={working}>Revoke</button>
          </div>
        ))}
        {made && (
          <div className="coachmade">
            <strong>{made.name} is ready</strong>
            <p className="sub">
              Add this as a custom connector in that assistant (no authentication). Copy it now: it is not shown again.
              Treat it like a password — anyone holding it has this coach's access.
            </p>
            <code>{made.url}</code>
            <button className="bigbtn" onClick={() => void copy(made.url, 'Coach link')}>🔌 Copy coach link</button>
            <button className="linkbtn" onClick={() => setMade(null)}>Done</button>
          </div>
        )}
        <label className="fieldlabel">Add a coach</label>
        <input value={name} onChange={e => setName(e.target.value)} maxLength={40} placeholder="Name it after the assistant, e.g. ChatGPT coach" />
        <div className="choicegrid two">
          <button className={'choice' + (scope === 'plan' ? ' active' : '')} onClick={() => setScope('plan')}>Can queue workouts</button>
          <button className={'choice' + (scope === 'read' ? ' active' : '')} onClick={() => setScope('read')}>Read only</button>
        </div>
        <button className="bigbtn" onClick={() => void create()} disabled={working || !name.trim()}>
          {working ? 'Working…' : 'Create coach link'}
        </button>
        {(error || coach.error) && <p className="sub">⚠ {error || coach.error}</p>}
        <label className="fieldlabel">Open links</label>
        <p className="sub">
          {coach.publicRead
            ? 'On: the connector URL, progress link and Custom GPT action above work for anyone who has them, read-only. Once your assistants use coach links, turn this off to make your log private.'
            : 'Off: your log is private. Only coach links can read it; the URLs in AI access above are refused.'}
        </p>
        <button className="linkbtn" onClick={toggleOpen} disabled={working}>
          {coach.publicRead ? 'Turn off open links' : 'Turn open links back on'}
        </button>
      </div>
    </>
  )
}

function MuscleLevelSettings({ data, upd }: { data: AppData; upd: (patch: Partial<Settings>) => void }) {
  const [preview, setPreview] = useState(false)
  const now = Date.now()
  const before = preview ? muscleLevelsV1(data, now) : null
  const after = preview ? muscleLevelsV2(data, now) : null
  const defaults = { Chest: 6, Back: 6, Shoulders: 5, Biceps: 4, Triceps: 4, Legs: 6, Glutes: 3, Core: 3 }
  return <>
    <h2 className="sectionhead">Muscle Levels</h2>
    <div className="card formcard">
      <p className="sub">Current scoring: V{data.settings.muscleLevelsVersion === 2 ? 2 : 1}. V2 has harder levels, separate weekly targets and confirmed progression rewards. No workout history is changed.</p>
      <button className="linkbtn" onClick={() => setPreview(!preview)}>{preview ? 'Hide comparison' : 'Preview V1 vs V2'}</button>
      {before && after && <div>
        {after.muscles.map((m, i) => <p key={m.muscle}>{m.muscle}: Lv {before.muscles[i].level} ({Math.round(before.muscles[i].xp)} XP) → Lv {m.level} ({Math.round(m.xp)} XP)</p>)}
        <p className="sub">Switching recalculates all historical scores. This is a game recalibration, not muscle loss.</p>
        <button className="bigbtn" onClick={() => { if (window.confirm('Apply V2 recalibration? Your historical workout log stays unchanged.')) upd({ muscleLevelsVersion: 2 }) }}>Use V2</button>
      </div>}
      {data.settings.muscleLevelsVersion === 2 && <button className="linkbtn" onClick={() => { if (window.confirm('Return to V1 scoring?')) upd({ muscleLevelsVersion: 1 }) }}>Return to V1</button>}
      <label className="fieldlabel">V2 weekly direct set targets</label>
      {LEVEL_MUSCLES.map(m => <NumField key={m} label={m} value={data.settings.muscleWeeklyTargets?.[m] ?? defaults[m]} min={1} step={1} onChange={v => upd({ muscleWeeklyTargets: { ...data.settings.muscleWeeklyTargets, [m]: Math.max(1, Math.min(30, Math.round(v))) } })} />)}
      <p className="sub">Targets are game and programming goals, not biological minimums. Adjust outside workouts as needed.</p>
    </div>
  </>
}
