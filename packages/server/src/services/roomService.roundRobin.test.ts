import { afterEach, describe, expect, it } from 'vitest'
import { chatRepo } from '../repositories/chatRepository.js'
import { roomRepo } from '../repositories/roomRepository.js'
import * as roomService from './roomService.js'

const createdRoomIds: string[] = []
let sequence = 0

function createRoom() {
  sequence += 1
  const { room } = roomService.createRoom(`socket-${sequence}`, `owner-${sequence}`)
  createdRoomIds.push(room.id)
  return room
}

afterEach(() => {
  for (const roomId of createdRoomIds.splice(0)) {
    roomRepo.delete(roomId)
    chatRepo.deleteRoom(roomId)
  }
})

describe('roomService roundRobin settings', () => {
  it('creates rooms with roundRobin off and auto-remove on', () => {
    const room = createRoom()

    expect(room.roundRobin).toBe(false)
    expect(room.autoRemovePlayed).toBe(true)
    expect(room.lastPlayedRequester).toBeUndefined()
  })

  it('updates roundRobin while autoRemovePlayed is on', () => {
    const room = createRoom()

    roomService.updateSettings(room.id, { roundRobin: true })
    expect(room.roundRobin).toBe(true)

    roomService.updateSettings(room.id, { roundRobin: false })
    expect(room.roundRobin).toBe(false)
  })

  it('forces roundRobin off when autoRemovePlayed is false in the same request', () => {
    const room = createRoom()
    roomService.updateSettings(room.id, { roundRobin: true })
    expect(room.roundRobin).toBe(true)

    roomService.updateSettings(room.id, { autoRemovePlayed: false, roundRobin: true })
    expect(room.autoRemovePlayed).toBe(false)
    expect(room.roundRobin).toBe(false)
  })

  it('keeps roundRobin off while autoRemovePlayed is already off', () => {
    const room = createRoom()
    roomService.updateSettings(room.id, { autoRemovePlayed: false })

    roomService.updateSettings(room.id, { roundRobin: true })
    expect(room.roundRobin).toBe(false)

    // Re-enabling auto-remove does not resurrect a rejected round-robin request.
    roomService.updateSettings(room.id, { autoRemovePlayed: true })
    expect(room.roundRobin).toBe(false)
  })
})

describe('toPublicRoomState roundRobin fields', () => {
  it('exposes roundRobin, lastPlayedRequester and serialized like timestamps', () => {
    const room = createRoom()
    roomService.updateSettings(room.id, { roundRobin: true })
    room.lastPlayedRequester = 'A'
    room.trackLikeTimestamps.set('t1', 123)
    room.trackLikeTimestamps.set('t2', 456)

    const state = roomService.toPublicRoomState(room)
    expect(state.roundRobin).toBe(true)
    expect(state.lastPlayedRequester).toBe('A')
    expect(state.trackLikeTimestamps).toEqual({ t1: 123, t2: 456 })

    // Member projection spreads the public state, so it carries the same fields.
    const memberState = roomService.toPublicRoomStateForMember(room)
    expect(memberState.roundRobin).toBe(true)
    expect(memberState.lastPlayedRequester).toBe('A')
    expect(memberState.trackLikeTimestamps).toEqual({ t1: 123, t2: 456 })
  })
})
