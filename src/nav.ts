import { createContext, useContext } from 'react'

export type View =
  | { name: 'home' }
  | { name: 'session'; sessionId: string }
  | { name: 'editWorkout'; workoutId: string }
  | { name: 'editExercise'; exerciseId: string | null; back: View; addToWorkoutId?: string; addToSessionId?: string }
  | { name: 'exercises' }
  | { name: 'history' }
  | { name: 'progress'; exerciseId?: string }
  | { name: 'settings' }

// Screens that are part of a workout: the workout itself, and an exercise
// being created from its picker (which comes straight back to it).
export function inWorkout(v: View): boolean {
  return v.name === 'session' || (v.name === 'editExercise' && v.addToSessionId !== undefined)
}

// Leaving a workout by any route (Finish, Save & continue later, Discard, the
// back button or gesture, a bottom tab) stops its timers.
export function leavesWorkout(from: View, to: View): boolean {
  return inWorkout(from) && !inWorkout(to)
}

export const NavCtx = createContext<{ view: View; go: (v: View) => void }>(null!)
export const useNav = () => useContext(NavCtx)
