import { describe, expect, it } from 'vitest'
import { HistoryNav, type HistoryLike } from '../src/history'
import type { View } from '../src/nav'

// A browser history: entries, a position, and popstate delivered later (as a
// real browser does) when flush() is called.
class FakeHistory implements HistoryLike {
  entries: unknown[] = [null]
  idx = 0
  exited = false
  private queued: number[] = []
  nav!: HistoryNav
  get state() { return this.entries[this.idx] }
  pushState(d: unknown) {
    this.entries = this.entries.slice(0, this.idx + 1)
    this.entries.push(structuredClone(d))
    this.idx++
  }
  replaceState(d: unknown) { this.entries[this.idx] = structuredClone(d) }
  go(delta: number) { this.queued.push(delta) }
  flush() {
    for (const d of this.queued.splice(0)) {
      const t = this.idx + d
      if (t < 0) { this.exited = true; continue }
      this.idx = Math.min(t, this.entries.length - 1)
      this.nav.onPop(this.state)
    }
  }
  // The phone's back gesture.
  back() { this.go(-1); this.flush() }
}

const setup = (h = new FakeHistory()) => {
  const nav = new HistoryNav(h)
  h.nav = nav
  const shown: View[] = []
  nav.listen(v => shown.push(v))
  return { h, nav, shown }
}

const home: View = { name: 'home' }
const library: View = { name: 'exercises' }
const editor: View = { name: 'editExercise', exerciseId: 'x', back: library }

describe('HistoryNav', () => {
  it('starts on Train as the first entry, and back from there leaves the app', () => {
    const { h, nav } = setup()
    expect(nav.view).toEqual(home)
    expect(h.entries).toEqual([{ i: 0, v: home }])
    h.back()
    expect(h.exited).toBe(true)
  })

  it('backs out of an exercise one screen at a time', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.go(editor)
    h.back()
    expect(nav.view).toEqual(library)
    h.back()
    expect(nav.view).toEqual(home)
    expect(h.exited).toBe(false)
    h.back()
    expect(h.exited).toBe(true)
  })

  it('treats the in-app back button and Save as a real back, so the gesture does not reopen the editor', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.go(editor)
    nav.go(library) // ‹ or Save
    expect(nav.view).toEqual(library)
    h.flush()
    expect(nav.view).toEqual(library)
    expect(h.idx).toBe(1)
    h.back()
    expect(nav.view).toEqual(home)
  })

  it('keeps going deeper as a trail: workout → exercise → back → back', () => {
    const { h, nav } = setup()
    const session: View = { name: 'session', sessionId: 's' }
    const fromSession: View = { name: 'editExercise', exerciseId: null, back: session, addToSessionId: 's' }
    nav.go(session)
    nav.go(fromSession)
    h.back()
    expect(nav.view).toEqual(session)
    h.back()
    expect(nav.view).toEqual(home)
  })

  it('makes each tab one step from Train, however deep you were', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.go(editor)
    nav.go({ name: 'progress', exerciseId: 'x' })
    nav.tab({ name: 'history' })
    expect(nav.view).toEqual({ name: 'history' })
    h.flush()
    expect(nav.view).toEqual({ name: 'history' })
    expect(h.idx).toBe(1)
    expect(h.entries[1]).toEqual({ i: 1, v: { name: 'history' }, p: home })
    h.back()
    expect(nav.view).toEqual(home)
    h.back()
    expect(h.exited).toBe(true)
  })

  it('switches between tabs without building a trail', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.tab({ name: 'history' })
    nav.tab({ name: 'settings' })
    expect(h.entries).toHaveLength(2)
    h.back()
    expect(nav.view).toEqual(home)
  })

  it('goes straight to Train from the Train tab', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.go(editor)
    nav.tab(home)
    expect(nav.view).toEqual(home)
    h.flush()
    expect(h.idx).toBe(0)
    expect(nav.view).toEqual(home)
    nav.tab(home)
    expect(h.entries).toHaveLength(3)
  })

  it('comes back on the same screen after a reload, with back still working', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.go(editor)
    const again = setup(h)
    expect(again.nav.view).toEqual(editor)
    h.back()
    expect(again.nav.view).toEqual(library)
    h.back()
    expect(again.nav.view).toEqual(home)
  })

  it('after a reload, the in-app back button still goes back rather than forward', () => {
    const { h, nav } = setup()
    nav.tab(library)
    nav.go(editor)
    const again = setup(h)
    again.nav.go(library) // ‹
    h.flush()
    expect(h.idx).toBe(1)
    expect(again.nav.view).toEqual(library)
    h.back()
    expect(again.nav.view).toEqual(home)
  })

  it('ignores history state it did not write', () => {
    const h = new FakeHistory()
    h.entries = [{ i: 2, v: { name: 'nope' } }]
    const { nav } = setup(h)
    expect(nav.view).toEqual(home)
    expect(h.entries[0]).toEqual({ i: 0, v: home })
    nav.onPop({ foo: 1 })
    expect(nav.view).toEqual(home)
  })
})
