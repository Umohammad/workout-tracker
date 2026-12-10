import type { View } from './nav'

// Screens as browser history, so the phone's back gesture (or the browser's
// back button) steps back one screen at a time instead of leaving the app.
//
// Every screen change is a history entry carrying { i, v, p }: its depth, the
// screen itself and the screen before it. Entry 0 is always Train (home), so backing out of the app only
// happens from there. Because each entry carries its screen, a reload (an app
// update, or the phone discarding the page) comes back on the same screen and
// back still walks the same trail.
//
// - go(v): a new screen pushes an entry. Going to the screen one step back
//   (the in-app ‹ buttons, Save, Delete) is a real back, so the trail never
//   grows a loop.
// - tab(v): the bottom tabs reset the trail to Train → that tab, so back from
//   any tab returns to Train and back from Train leaves the app.

export interface HistoryLike {
  readonly state: unknown
  pushState(data: unknown, unused: string): void
  replaceState(data: unknown, unused: string): void
  go(delta: number): void
}

interface Entry {
  i: number
  v: View
  // The screen one step back, so the in-app ‹ can still go back (rather than
  // forward) after a reload, when the rest of the trail is unknown.
  p?: View
}

const HOME: View = { name: 'home' }
const NAMES = new Set<View['name']>(['home', 'session', 'editWorkout', 'editExercise', 'exercises', 'history', 'progress', 'settings'])

const isView = (v: unknown): v is View => !!v && typeof v === 'object' && NAMES.has((v as View).name)
const same = (a: View | undefined, b: View | undefined) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b)

function isEntry(s: unknown): s is Entry {
  if (!s || typeof s !== 'object') return false
  const e = s as Partial<Entry>
  return typeof e.i === 'number' && Number.isInteger(e.i) && e.i >= 0 && isView(e.v)
}

export class HistoryNav {
  view: View
  // What each entry shows, as far as this page load knows (entries made before
  // a reload are unknown until visited; their state says what they show).
  private stack: (View | undefined)[] = []
  private i = 0
  // A tab tap from deep in the trail first goes back to depth 1, then replaces
  // that entry with the tab: this is the tab waiting for that back to land.
  private pending: View | null = null
  private show: (v: View) => void = () => {}

  constructor(private h: HistoryLike) {
    const s = h.state
    if (isEntry(s) && (s.i > 0 || s.v.name === 'home')) {
      this.i = s.i
      if (s.i > 0) this.stack[s.i - 1] = isView(s.p) ? s.p : undefined
      this.stack[s.i] = s.v
      this.view = s.v
    } else {
      this.stack = [HOME]
      this.view = HOME
      h.replaceState({ i: 0, v: HOME }, '')
    }
  }

  listen(show: (v: View) => void) {
    this.show = show
  }

  private set(i: number, v: View, p?: unknown) {
    this.i = i
    this.stack.length = i + 1
    if (i > 0 && isView(p)) this.stack[i - 1] = p
    this.stack[i] = v
    this.view = v
    this.show(v)
  }

  go(v: View) {
    if (same(v, this.view)) return
    if (this.i > 0 && same(this.stack[this.i - 1], v)) {
      // Shown now; the popstate that follows lands on the same entry.
      this.set(this.i - 1, v)
      this.h.go(-1)
      return
    }
    const i = this.i + 1
    this.h.pushState({ i, v, p: this.view }, '')
    this.set(i, v)
  }

  tab(v: View) {
    const want = v.name === 'home' ? 0 : 1
    const target = want === 0 ? HOME : v
    if (this.i > want) {
      this.pending = want === 0 ? null : v
      const from = this.i
      this.set(want, target)
      this.h.go(want - from)
      return
    }
    if (this.i === want) {
      if (!same(target, this.view)) {
        this.h.replaceState(want === 0 ? { i: 0, v: HOME } : { i: 1, v: target, p: HOME }, '')
        this.set(want, target)
      }
      return
    }
    this.h.pushState({ i: 1, v, p: HOME }, '')
    this.set(1, v, HOME)
  }

  // The browser moved to another entry: the back gesture, or a go() above.
  onPop(state: unknown) {
    const e: Entry = isEntry(state) ? state : { i: 0, v: HOME }
    if (this.pending && e.i === 1) {
      const v = this.pending
      this.pending = null
      this.h.replaceState({ i: 1, v, p: HOME }, '')
      this.set(1, v, HOME)
      return
    }
    this.pending = null
    if (e.i === this.i && same(e.v, this.view)) return
    this.set(e.i, e.v, e.p)
  }
}
