import { ERROR_CODE, EVENTS, LIMITS, type User } from '@music-together/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TypedServer, TypedSocket } from '../middleware/types.js'
import { chatRepo } from '../repositories/chatRepository.js'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'
import { registerRoomController } from './roomController.js'

type SocketHandler = (this: TypedSocket, data?: unknown) => void

const mounted: Array<{ roomId: string; socketIds: string[] }> = []
let sequence = 0

function makeRoom(roomId: string, owner: User, admin: User): RoomData {
  return {
    id: roomId,
    name: roomId,
    password: null,
    creatorId: owner.id,
    hostId: owner.id,
    adminUserIds: new Set([admin.id]),
    audioQuality: 128,
    users: [owner, admin],
    queue: [],
    defaultQueue: [],
    currentTrack: null,
    playState: { isPlaying: false, currentTime: 0, serverTimestamp: Date.now() },
    playMode: 'sequential',
    autoRemovePlayed: true,
    songLikes: true,
    roundRobin: false,
    persistent: false,
    persistentTtlHours: 0,
    trackLikes: new Map(),
    trackLikeTimestamps: new Map(),
    voteThreshold: 0.67,
    maxQueueSize: LIMITS.QUEUE_MAX_SIZE_DEFAULT,
    playedHistory: [],
  }
}

function mount(actor: 'owner' | 'admin', roomOverrides: Partial<RoomData> = {}) {
  sequence += 1
  const roomId = `room-settings-round-robin-${sequence}`
  const owner: User = { id: `owner-${sequence}`, nickname: 'Owner', role: 'owner' }
  const admin: User = { id: `admin-${sequence}`, nickname: 'Admin', role: 'admin' }
  const room = { ...makeRoom(roomId, owner, admin), ...roomOverrides }
  const handlers = new Map<string, SocketHandler>()
  const socketId = `${actor}-socket-${sequence}`
  const userId = actor === 'owner' ? owner.id : admin.id
  const toEmit = vi.fn()
  const socket = {
    id: socketId,
    on: vi.fn((event: string, handler: SocketHandler) => {
      handlers.set(event, handler)
      return socket
    }),
    emit: vi.fn(),
    to: vi.fn(() => ({ emit: toEmit })),
    leave: vi.fn(),
    join: vi.fn(),
  } as unknown as TypedSocket
  const io = { to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as TypedServer

  roomRepo.set(roomId, room)
  chatRepo.createRoom(roomId)
  roomRepo.setSocketMapping(socketId, roomId, userId)
  mounted.push({ roomId, socketIds: [socketId] })
  registerRoomController(io, socket)

  return {
    room,
    socket,
    toEmit,
    sendSettings(data: unknown) {
      const handler = handlers.get(EVENTS.ROOM_SETTINGS)
      if (!handler) throw new Error('ROOM_SETTINGS handler was not registered')
      handler.call(socket, data)
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const { roomId, socketIds } of mounted.splice(0)) {
    for (const socketId of socketIds) roomRepo.deleteSocketMapping(socketId)
    roomRepo.delete(roomId)
    chatRepo.deleteRoom(roomId)
  }
})

describe('ROOM_SETTINGS roundRobin', () => {
  it('rejects enabling roundRobin while autoRemovePlayed is off with a clear message', () => {
    const fixture = mount('owner', { autoRemovePlayed: false })

    fixture.sendSettings({ roundRobin: true })

    expect(fixture.socket.emit).toHaveBeenCalledWith(EVENTS.ROOM_ERROR, {
      code: ERROR_CODE.INVALID_INPUT,
      message: '启用轮流点歌需要先开启「播完自动移出」',
    })
    expect(fixture.room.roundRobin).toBe(false)
  })

  it('rejects a same-request disable of auto-remove together with roundRobin on', () => {
    const fixture = mount('owner', { autoRemovePlayed: true })

    fixture.sendSettings({ autoRemovePlayed: false, roundRobin: true })

    expect(fixture.socket.emit).toHaveBeenCalledWith(
      EVENTS.ROOM_ERROR,
      expect.objectContaining({ code: ERROR_CODE.INVALID_INPUT }),
    )
    expect(fixture.room.autoRemovePlayed).toBe(true)
    expect(fixture.room.roundRobin).toBe(false)
  })

  it('lets the owner enable roundRobin and broadcasts it to everyone', () => {
    const fixture = mount('owner', { autoRemovePlayed: true })

    fixture.sendSettings({ roundRobin: true })

    expect(fixture.room.roundRobin).toBe(true)
    expect(fixture.socket.emit).toHaveBeenCalledWith(
      EVENTS.ROOM_SETTINGS,
      expect.objectContaining({ roundRobin: true }),
    )
    expect(fixture.toEmit).toHaveBeenCalledWith(EVENTS.ROOM_SETTINGS, expect.objectContaining({ roundRobin: true }))
    expect(fixture.socket.emit).not.toHaveBeenCalledWith(EVENTS.ROOM_ERROR, expect.anything())
  })

  it('allows enabling auto-remove and roundRobin together in one request', () => {
    const fixture = mount('owner', { autoRemovePlayed: false })

    fixture.sendSettings({ autoRemovePlayed: true, roundRobin: true })

    expect(fixture.room.autoRemovePlayed).toBe(true)
    expect(fixture.room.roundRobin).toBe(true)
  })

  it('lets admins toggle roundRobin but still blocks owner-only keys', () => {
    const fixture = mount('admin', { autoRemovePlayed: true })

    fixture.sendSettings({ roundRobin: true })
    expect(fixture.room.roundRobin).toBe(true)

    fixture.socket.emit.mockClear()
    fixture.sendSettings({ roundRobin: false, name: 'renamed' })
    expect(fixture.socket.emit).toHaveBeenCalledWith(
      EVENTS.ROOM_ERROR,
      expect.objectContaining({ code: ERROR_CODE.NO_PERMISSION }),
    )
    expect(fixture.room.roundRobin).toBe(true)
  })

  it('forces roundRobin off when disabling auto-remove', () => {
    const fixture = mount('owner', { autoRemovePlayed: true, roundRobin: true })

    fixture.sendSettings({ autoRemovePlayed: false, songLikes: false, roundRobin: false })

    expect(fixture.room.autoRemovePlayed).toBe(false)
    expect(fixture.room.roundRobin).toBe(false)
    expect(fixture.toEmit).toHaveBeenCalledWith(
      EVENTS.ROOM_SETTINGS,
      expect.objectContaining({ autoRemovePlayed: false, roundRobin: false }),
    )
  })
})
