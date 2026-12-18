import { createContext } from 'react'
import { defineAbilityFor, type AppAbility } from '@music-together/shared'

const defaultAbility = defineAbilityFor('member')

export const AbilityContext = createContext<AppAbility>(defaultAbility)
