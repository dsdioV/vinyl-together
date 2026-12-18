import { getPersistentAudioEngine } from './persistentAudio'

let unlocked = false

export function isAudioUnlocked(): boolean {
  return unlocked
}

/**
 * Call within a real user interaction (click / keydown).
 * Unlocks the single persistent HTMLAudioElement so all subsequent track
 * transitions reuse the same user-activated media element in background/lock-screen.
 */
export async function unlockAudio(): Promise<void> {
  if (unlocked) return

  await getPersistentAudioEngine().unlock()
  unlocked = true
}

export function resetAudioUnlockForTest(): void {
  unlocked = false
}
