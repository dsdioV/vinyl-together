import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, DefaultQueueTrackRef, Track } from '@music-together/shared'
import { LIMITS } from '@music-together/shared'
import { InMemoryChatRepository } from '../repositories/chatRepository.js'
import { InMemoryRoomRepository } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'
import { LocalAudioService } from './localAudioService.js'
import { RoomPersistenceService } from './roomPersistenceService.js'
import { ROOM_SNAPSHOT_VERSION } from './roomPersistenceSchema.js'

const tempDirs: string[] = []

async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vinyl-room-persist-'))
  tempDirs.push(dir)
  return dir
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function makeOnlineTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Song ${id}`,
    artist: ['Artist A'],
    album: 'Album A',
    duration: 240,
    cover: 'https://example.com/cover.jpg',
    source: 'netease',
    sourceId: `src-${id}`,
    urlId: `url-${id}`,
    streamUrl: `https://cdn.example.com/${id}.mp3`,
    fallbackStreamUrl: `https://backup.example.com/${id}.mp3`,
    requestedBy: 'Alice',
    ...overrides,
  }
}

function makeRoom(id: string, overrides: Partial<RoomData> = {}): RoomData {
  return {
    id,
    name: `Room ${id}`,
    password: 'secret-pass',
    creatorId: 'user-owner',
    hostId: 'user-owner',
    adminUserIds: new Set(['user-admin']),
    audioQuality: 320,
    users: [{ id: 'user-owner', nickname: 'Alice', role: 'owner' }],
    queue: [makeOnlineTrack('t1')],
    defaultQueue: [
      {
        id: 'dq-1',
        source: 'tencent',
        sourceId: '001122',
        mediaMid: 'MM001122',
        title: 'Default Song',
        artist: ['Singer'],
      },
    ],
    currentTrack: makeOnlineTrack('t1'),
    playState: {
      isPlaying: true,
      currentTime: 30,
      serverTimestamp: 1_700_000_000_000,
    },
    playMode: 'loop-all',
    autoRemovePlayed: true,
    songLikes: true,
    roundRobin: true,
    lastPlayedRequester: 'Alice',
    roundRobinOrder: ['Bob', 'Alice'],
    persistent: true,
    persistentTtlHours: 0,
    emptySince: null,
    trackLikes: new Map([['t1', new Set(['user-owner', 'user-admin'])]]),
    trackLikeTimestamps: new Map([['t1', 1_700_000_000_123]]),
    voteThreshold: 0.67,
    maxQueueSize: 500,
    playedHistory: [
      {
        track: makeOnlineTrack('prev-1'),
        playedAt: 1_699_999_900_000,
        requestedBy: 'Bob',
      },
    ],
    ...overrides,
  }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('RoomPersistenceService', () => {
  it('round-trips full room state, strips ephemeral URLs, clamps chat history, and restores paused', async () => {
    const dir = await createTempWorkspace()
    const snapshotPath = path.join(dir, 'rooms-snapshot.json')

    const repo1 = new InMemoryRoomRepository()
    const chat1 = new InMemoryChatRepository()
    const room = makeRoom('ABC123')
    repo1.set(room.id, room)
    chat1.createRoom(room.id)
    for (let i = 0; i < LIMITS.CHAT_HISTORY_MAX + 15; i += 1) {
      const msg: ChatMessage = {
        id: `msg-${i}`,
        userId: 'user-owner',
        nickname: 'Alice',
        content: `hello ${i}`,
        timestamp: 1_700_000_000_000 + i,
        type: 'user',
      }
      chat1.addMessage(room.id, msg)
    }

    const saveNow = 1_700_000_012_500
    const service1 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      debounceMs: 50,
      preserveLocalAudio: false,
      now: () => saveNow,
      roomRepo: repo1,
      chatRepo: chat1,
      estimateCurrentTime: () => 42.5,
      scheduleDeletion: vi.fn(),
      registerRefMediaMids: vi.fn(),
    })

    await service1.load()
    service1.markDirty(true)
    await service1.flush()

    const rawSnapshot = JSON.parse(await readFile(snapshotPath, 'utf-8')) as {
      version: number
      rooms: Array<{ room: Record<string, unknown>; chatHistory: ChatMessage[] }>
    }
    expect(rawSnapshot.version).toBe(ROOM_SNAPSHOT_VERSION)
    expect(rawSnapshot.rooms).toHaveLength(1)
    expect(rawSnapshot.rooms[0]!.room.users).toBeUndefined()
    expect(JSON.stringify(rawSnapshot)).not.toContain('cdn.example.com')
    expect(JSON.stringify(rawSnapshot)).not.toContain('backup.example.com')

    // Simulate process restart into brand-new repositories
    const bootNow = 1_700_000_500_000
    const repo2 = new InMemoryRoomRepository()
    const chat2 = new InMemoryChatRepository()
    const scheduleDeletion = vi.fn()
    const registerRefMediaMids = vi.fn()

    const service2 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      debounceMs: 50,
      preserveLocalAudio: false,
      now: () => bootNow,
      roomRepo: repo2,
      chatRepo: chat2,
      scheduleDeletion,
      registerRefMediaMids,
    })

    const loadResult = await service2.load()
    expect(loadResult).toEqual({
      restoredRooms: 1,
      expiredRooms: 0,
      restoredAssets: 0,
      prunedLocalTrackRooms: 0,
      usedBackup: false,
    })

    const restored = repo2.get('ABC123')
    expect(restored).toBeDefined()
    expect(restored!.name).toBe('Room ABC123')
    expect(restored!.password).toBe('secret-pass')
    expect(restored!.creatorId).toBe('user-owner')
    expect(restored!.adminUserIds).toEqual(new Set(['user-admin']))
    expect(restored!.users).toEqual([])
    expect(restored!.playState).toEqual({
      isPlaying: false,
      currentTime: 42.5,
      serverTimestamp: bootNow,
    })
    expect(restored!.restoredPaused).toBe(true)
    expect(restored!.currentTrack?.streamUrl).toBeUndefined()
    expect(restored!.currentTrack?.fallbackStreamUrl).toBeUndefined()
    expect(restored!.queue[0]?.streamUrl).toBeUndefined()
    expect(restored!.playedHistory[0]?.track.streamUrl).toBeUndefined()
    expect(restored!.trackLikes.get('t1')).toEqual(new Set(['user-owner', 'user-admin']))
    expect(restored!.trackLikeTimestamps.get('t1')).toBe(1_700_000_000_123)
    expect(restored!.lastPlayedRequester).toBe('Alice')
    expect(restored!.roundRobinOrder).toEqual(['Bob', 'Alice'])
    expect(restored!.emptySince).toBe(bootNow)

    expect(registerRefMediaMids).toHaveBeenCalledWith(restored!.defaultQueue)
    expect(scheduleDeletion).toHaveBeenCalledWith('ABC123', undefined, bootNow)

    const restoredChat = chat2.getHistory('ABC123')
    expect(restoredChat).toHaveLength(LIMITS.CHAT_HISTORY_MAX)
    expect(restoredChat[0]?.id).toBe('msg-15')
    expect(restoredChat[restoredChat.length - 1]?.id).toBe(`msg-${LIMITS.CHAT_HISTORY_MAX + 14}`)
  })

  it('enforces unified emptySince expiration rules across restarts', async () => {
    const dir = await createTempWorkspace()
    const snapshotPath = path.join(dir, 'rooms-snapshot.json')

    const t0 = 1_700_000_000_000
    const gracePeriodMs = 300_000 // 5 minutes

    const repo1 = new InMemoryRoomRepository()
    const chat1 = new InMemoryChatRepository()

    // 1. Occupied non-persistent room at shutdown -> gets fresh grace window from bootNow
    repo1.set('OCCUPIED', makeRoom('OCCUPIED', { persistent: false, persistentTtlHours: 0, emptySince: null }))
    // 2. Empty non-persistent room still within grace at boot -> keeps original emptySince
    repo1.set(
      'EMPTY_OK',
      makeRoom('EMPTY_OK', { persistent: false, persistentTtlHours: 0, users: [], emptySince: t0 - 60_000 }),
    )
    // 3. Empty non-persistent room already past grace at boot -> dropped immediately
    repo1.set(
      'EMPTY_EXP',
      makeRoom('EMPTY_EXP', { persistent: false, persistentTtlHours: 0, users: [], emptySince: t0 - 400_000 }),
    )
    // 4. Persistent room with 2h TTL empty for 1h -> survives, keeps original emptySince (no TTL reset)
    repo1.set(
      'PERSIST_OK',
      makeRoom('PERSIST_OK', {
        persistent: true,
        persistentTtlHours: 2,
        users: [],
        emptySince: t0 - 3_600_000,
      }),
    )
    // 5. Persistent room with 2h TTL empty for 3h -> dropped immediately
    repo1.set(
      'PERSIST_EXP',
      makeRoom('PERSIST_EXP', {
        persistent: true,
        persistentTtlHours: 2,
        users: [],
        emptySince: t0 - 3 * 3_600_000,
      }),
    )
    // 6. Persistent room with TTL = 0 empty for 30 days -> never expires
    repo1.set(
      'PERSIST_INF',
      makeRoom('PERSIST_INF', {
        persistent: true,
        persistentTtlHours: 0,
        users: [],
        emptySince: t0 - 30 * 24 * 3_600_000,
      }),
    )

    const writer = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: false,
      gracePeriodMs,
      now: () => t0,
      roomRepo: repo1,
      chatRepo: chat1,
      estimateCurrentTime: () => 0,
      scheduleDeletion: vi.fn(),
    })
    await writer.load()
    writer.markDirty(true)
    await writer.flush()

    // Boot 10 seconds later
    const bootNow = t0 + 10_000
    const repo2 = new InMemoryRoomRepository()
    const chat2 = new InMemoryChatRepository()
    const scheduleDeletion = vi.fn()
    const reader = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: false,
      gracePeriodMs,
      now: () => bootNow,
      roomRepo: repo2,
      chatRepo: chat2,
      scheduleDeletion,
    })

    const result = await reader.load()
    expect(result.restoredRooms).toBe(4)
    expect(result.expiredRooms).toBe(2)

    expect(repo2.get('OCCUPIED')?.emptySince).toBe(bootNow)
    expect(repo2.get('EMPTY_OK')?.emptySince).toBe(t0 - 60_000)
    expect(repo2.get('EMPTY_EXP')).toBeUndefined()
    expect(repo2.get('PERSIST_OK')?.emptySince).toBe(t0 - 3_600_000)
    expect(repo2.get('PERSIST_EXP')).toBeUndefined()
    expect(repo2.get('PERSIST_INF')?.emptySince).toBe(t0 - 30 * 24 * 3_600_000)
    expect(scheduleDeletion).toHaveBeenCalledTimes(4)
  })

  it('rotates valid snapshots to .bak, recovers when primary is corrupt, and fails loudly if both are corrupt', async () => {
    const dir = await createTempWorkspace()
    const snapshotPath = path.join(dir, 'rooms-snapshot.json')
    const backupPath = `${snapshotPath}.bak`
    const tmpPath = `${snapshotPath}.tmp`

    const repo1 = new InMemoryRoomRepository()
    const chat1 = new InMemoryChatRepository()
    repo1.set('ROOM1', makeRoom('ROOM1', { name: 'Snapshot V1' }))

    const service1 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: false,
      roomRepo: repo1,
      chatRepo: chat1,
      estimateCurrentTime: () => 0,
      scheduleDeletion: vi.fn(),
    })
    await service1.load()
    service1.markDirty(true)
    await service1.flush()

    // Second write rotates V1 into .bak and writes V2 to primary
    repo1.get('ROOM1')!.name = 'Snapshot V2'
    service1.markDirty(true)
    await service1.flush()

    expect(await pathExists(snapshotPath)).toBe(true)
    expect(await pathExists(backupPath)).toBe(true)
    expect(await pathExists(tmpPath)).toBe(false)

    // Corrupt primary and drop a stale .tmp file
    await writeFile(snapshotPath, '{corrupted json', 'utf-8')
    await writeFile(tmpPath, 'stale partial', 'utf-8')

    const repo2 = new InMemoryRoomRepository()
    const chat2 = new InMemoryChatRepository()
    const service2 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: false,
      roomRepo: repo2,
      chatRepo: chat2,
      scheduleDeletion: vi.fn(),
    })

    const recovery = await service2.load()
    expect(recovery.usedBackup).toBe(true)
    expect(recovery.restoredRooms).toBe(1)
    expect(repo2.get('ROOM1')?.name).toBe('Snapshot V1')
    expect(await pathExists(tmpPath)).toBe(false)
    // Clean primary should have been rewritten from the recovered state
    expect(JSON.parse(await readFile(snapshotPath, 'utf-8')).rooms[0].room.name).toBe('Snapshot V1')

    // Now corrupt BOTH primary and backup: must throw loudly without overwriting disk
    await writeFile(snapshotPath, 'broken-primary', 'utf-8')
    await writeFile(backupPath, 'broken-backup', 'utf-8')

    const service3 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: false,
      roomRepo: new InMemoryRoomRepository(),
      chatRepo: new InMemoryChatRepository(),
      scheduleDeletion: vi.fn(),
    })
    await expect(service3.load()).rejects.toThrow('Room persistence snapshot is corrupt')
    expect(await readFile(snapshotPath, 'utf-8')).toBe('broken-primary')
    expect(await readFile(backupPath, 'utf-8')).toBe('broken-backup')
  })

  it('freezes dirty marks during shutdown so subsequent disconnects do not overwrite occupied state', async () => {
    const dir = await createTempWorkspace()
    const snapshotPath = path.join(dir, 'rooms-snapshot.json')

    const repo = new InMemoryRoomRepository()
    const chat = new InMemoryChatRepository()
    const room = makeRoom('LIVE1', { emptySince: null })
    repo.set(room.id, room)

    const service = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      debounceMs: 60_000,
      preserveLocalAudio: false,
      roomRepo: repo,
      chatRepo: chat,
      estimateCurrentTime: () => 15,
      scheduleDeletion: vi.fn(),
    })
    await service.load()

    await service.shutdown()

    // Simulate socket disconnect firing AFTER shutdown flush
    room.users = []
    room.emptySince = 1_700_000_000_000
    service.markDirty(true)
    await service.flush()

    const persisted = JSON.parse(await readFile(snapshotPath, 'utf-8')) as {
      rooms: Array<{ room: { emptySince: number | null } }>
    }
    expect(persisted.rooms[0]?.room.emptySince).toBeNull()
  })

  it('persists local audio assets, prunes missing files and orphan dirs on boot, and cleans up on room delete', async () => {
    const dir = await createTempWorkspace()
    const snapshotPath = path.join(dir, 'rooms-snapshot.json')
    const localAudioDir = path.join(dir, 'local-audio')

    const local1 = new LocalAudioService({ dataDir: localAudioDir, preserveAssets: true })
    await local1.initialize()

    const repo1 = new InMemoryRoomRepository()
    const chat1 = new InMemoryChatRepository()
    const service1 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: true,
      roomRepo: repo1,
      chatRepo: chat1,
      localAudioService: local1,
      estimateCurrentTime: () => 50,
      scheduleDeletion: vi.fn(),
    })
    await service1.load()

    const roomId = 'LOC001'
    const validAssetId = 'asset_valid_01'
    const missingAssetId = 'asset_missing_02'

    // Write valid audio + cover on disk (simulating uploaded assets after server boot)
    const validAssetDir = path.join(localAudioDir, 'assets', roomId, validAssetId)
    await mkdir(validAssetDir, { recursive: true })
    const audioPath = path.join(validAssetDir, 'primary.mp3')
    const coverPath = path.join(validAssetDir, 'cover.jpg')
    await writeFile(audioPath, Buffer.alloc(2048, 0x41))
    await writeFile(coverPath, Buffer.alloc(512, 0x42))

    // Also create a stale tmp file and orphan asset/room directories on disk
    const staleTmpFile = path.join(localAudioDir, 'tmp', 'unfinished.bin')
    await writeFile(staleTmpFile, 'partial')
    const orphanAssetDir = path.join(localAudioDir, 'assets', roomId, 'asset_orphan_99')
    await mkdir(orphanAssetDir, { recursive: true })
    await writeFile(path.join(orphanAssetDir, 'primary.mp3'), 'orphan')
    const orphanRoomDir = path.join(localAudioDir, 'assets', 'DEADROOM', 'asset_dead_01')
    await mkdir(orphanRoomDir, { recursive: true })
    await writeFile(path.join(orphanRoomDir, 'primary.mp3'), 'dead')

    // Restore valid + missing metadata into local1 so exportRoomAssets emits both
    const validMeta = {
      assetId: validAssetId,
      title: 'Valid Local Song',
      artist: ['Alice'],
      album: 'Local Album',
      duration: 123,
      uploadedByUserId: 'user-owner',
      uploadedByNickname: 'Alice',
      createdAt: 1_700_000_000_000,
      audioQuality: 320 as const,
      primaryFormat: 'mp3' as const,
      primaryMimeType: 'audio/mpeg' as const,
      hasFallback: false,
      codec: 'libmp3lame',
      bitrate: 320,
      originalFileName: 'valid.flac',
      hasCover: true,
    }
    const missingMeta = {
      ...validMeta,
      assetId: missingAssetId,
      title: 'Missing Local Song',
      originalFileName: 'missing.mp3',
      hasCover: false,
    }

    // Create temporary missing file just so local1 registers it before we delete it prior to restart
    const missingAssetDir = path.join(localAudioDir, 'assets', roomId, missingAssetId)
    await mkdir(missingAssetDir, { recursive: true })
    await writeFile(path.join(missingAssetDir, 'primary.mp3'), Buffer.alloc(1024, 0x43))

    await local1.restoreRoomAssets(roomId, [validMeta, missingMeta])

    const validTrack: Track = {
      id: 'trk-valid',
      title: 'Valid Local Song',
      artist: ['Alice'],
      album: 'Local Album',
      duration: 123,
      cover: '/api/rooms/LOC001/local-audio/assets/asset_valid_01/cover?token=old',
      source: 'local',
      sourceId: validAssetId,
      urlId: validAssetId,
      assetId: validAssetId,
      streamUrl: '/api/rooms/LOC001/local-audio/assets/asset_valid_01/stream?token=old',
      localAudioAccessExpiresAt: 1_700_000_999_999,
      requestedBy: 'Alice',
    }
    const missingTrack: Track = {
      id: 'trk-missing',
      title: 'Missing Local Song',
      artist: ['Alice'],
      album: 'Local Album',
      duration: 123,
      cover: '',
      source: 'local',
      sourceId: missingAssetId,
      urlId: missingAssetId,
      assetId: missingAssetId,
      requestedBy: 'Alice',
    }
    const defaultRefs: DefaultQueueTrackRef[] = [
      { id: 'dq-valid', source: 'local', sourceId: validAssetId, assetId: validAssetId, title: 'Valid Local Song', artist: ['Alice'] },
      { id: 'dq-missing', source: 'local', sourceId: missingAssetId, assetId: missingAssetId, title: 'Missing Local Song', artist: ['Alice'] },
    ]

    repo1.set(
      roomId,
      makeRoom(roomId, {
        queue: [validTrack, missingTrack],
        defaultQueue: defaultRefs,
        currentTrack: missingTrack,
        playedHistory: [
          { track: validTrack, playedAt: 1_700_000_000_001 },
          { track: missingTrack, playedAt: 1_700_000_000_002 },
        ],
        trackLikes: new Map([
          ['trk-valid', new Set(['user-owner'])],
          ['trk-missing', new Set(['user-owner'])],
        ]),
        trackLikeTimestamps: new Map([
          ['trk-valid', 100],
          ['trk-missing', 200],
        ]),
      }),
    )

    await service1.shutdown()
    await local1.shutdown()

    // Assets must survive local1.shutdown() when preserveAssets is true
    expect(await pathExists(audioPath)).toBe(true)

    // Delete the missing asset's file on disk before restart to simulate partial disk loss
    await rm(missingAssetDir, { recursive: true, force: true })

    // Boot fresh LocalAudioService + RoomPersistenceService
    const local2 = new LocalAudioService({ dataDir: localAudioDir, preserveAssets: true })
    await local2.initialize()
    // tmp/ must always be cleared on initialize
    expect(await pathExists(staleTmpFile)).toBe(false)
    expect(await pathExists(audioPath)).toBe(true)

    const repo2 = new InMemoryRoomRepository()
    const chat2 = new InMemoryChatRepository()
    const service2 = new RoomPersistenceService({
      enabled: true,
      snapshotPath,
      preserveLocalAudio: true,
      roomRepo: repo2,
      chatRepo: chat2,
      localAudioService: local2,
      scheduleDeletion: vi.fn(),
    })

    const loadResult = await service2.load()
    expect(loadResult.restoredRooms).toBe(1)
    expect(loadResult.restoredAssets).toBe(1)
    expect(loadResult.prunedLocalTrackRooms).toBe(1)

    // Valid asset restored with accurate quota bytes; missing & orphan directories pruned
    const localSnapshot = local2.snapshot(roomId)
    expect(localSnapshot.assets).toHaveLength(1)
    expect(localSnapshot.assets[0]?.assetId).toBe(validAssetId)
    expect(localSnapshot.usage.roomBytes).toBe(2048 + 512)
    expect(localSnapshot.usage.serverBytes).toBe(2048 + 512)
    expect(await pathExists(orphanAssetDir)).toBe(false)
    expect(await pathExists(orphanRoomDir)).toBe(false)

    // Broken local tracks pruned from queue, defaultQueue, currentTrack, playedHistory, trackLikes
    const restored = repo2.get(roomId)!
    expect(restored.queue.map((t) => t.id)).toEqual(['trk-valid'])
    expect(restored.queue[0]?.localAudioAccessExpiresAt).toBeUndefined()
    expect(restored.defaultQueue.map((r) => r.id)).toEqual(['dq-valid'])
    expect(restored.currentTrack).toBeNull()
    expect(restored.restoredPaused).toBe(false)
    expect(restored.playState.currentTime).toBe(0)
    expect(restored.playedHistory.map((h) => h.track.id)).toEqual(['trk-valid'])
    expect(restored.trackLikes.has('trk-missing')).toBe(false)
    expect(restored.trackLikes.has('trk-valid')).toBe(true)

    // Deleting the room must still physically remove its assets from disk
    await local2.cleanupRoom(roomId)
    expect(await pathExists(path.join(localAudioDir, 'assets', roomId))).toBe(false)
  })
})
