import type { TypedSocket } from '@/lib/socket'
import { createContext, useContext } from 'react'

export type ConnectionState = 'connecting' | 'connected' | 'disconnected'

export interface SocketContextValue {
  socket: TypedSocket
  isConnected: boolean
  connectionState: ConnectionState
}

export const SocketContext = createContext<SocketContextValue | null>(null)

export function useSocketContext(): SocketContextValue {
  const ctx = useContext(SocketContext)
  if (!ctx) throw new Error('useSocketContext must be used within SocketProvider')
  return ctx
}
