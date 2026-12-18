import { useMemo, type ReactNode } from 'react'
import { defineAbilityFor } from '@music-together/shared'
import { useRoomStore } from '@/stores/roomStore'
import { AbilityContext } from './abilityContext'

export function AbilityProvider({ children }: { children: ReactNode }) {
  const role = useRoomStore((s) => s.currentUser?.role ?? 'member')
  const ability = useMemo(() => defineAbilityFor(role), [role])

  return <AbilityContext.Provider value={ability}>{children}</AbilityContext.Provider>
}
