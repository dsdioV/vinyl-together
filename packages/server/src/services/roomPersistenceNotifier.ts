/**
 * Lightweight hook decoupling domain services from RoomPersistenceService.
 *
 * Services call `notifyRoomStateDirty()` after mutating in-memory room or chat
 * state without importing the persistence implementation (avoiding circular
 * dependencies and keeping unit tests side-effect free unless persistence is
 * explicitly started).
 */

type DirtyNotifier = (immediate: boolean) => void

let notifier: DirtyNotifier | null = null

export function setRoomPersistenceNotifier(fn: DirtyNotifier | null): void {
  notifier = fn
}

export function notifyRoomStateDirty(immediate = false): void {
  notifier?.(immediate)
}
