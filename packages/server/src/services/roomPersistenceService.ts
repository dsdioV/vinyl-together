import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { TypedServer } from '../middleware/types.js'
import { config } from '../config.js'
import type { ChatRepository, RoomRepository } from '../repositories/types.js'
import { chatRepo as defaultChatRepo } from '../repositories/chatRepository.js'
import { roomRepo as defaultRoomRepo } from '../repositories/roomRepository.js'
import { logger } from '../utils/logger.js'
import { localAudioService as defaultLocalAudioService, type LocalAudioService } from './localAudioService.js'
import { musicProvider as defaultMusicProvider } from './musicProvider.js'
import { computeRoomExpiration, scheduleDeletion as defaultScheduleDeletion } from './roomLifecycleService.js'
import { setRoomPersistenceNotifier } from './roomPersistenceNotifier.js'
import {
  deserializeRoomData,
  pruneMissingLocalTracks,
  ROOM_SNAPSHOT_VERSION,
  roomSnapshotFileSchema,
  serializeRoomRecord,
  type RoomSnapshotFile,
} from './roomPersistenceSchema.js'
import { estimateCurrentTime as defaultEstimateCurrentTime } from './syncService.js'

const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_MAX_ATTEMPTS = 4
const RENAME_RETRY_DELAY_MS = 40

export interface RoomPersistenceOptions {
  enabled?: boolean
  snapshotPath?: string
  debounceMs?: number
  preserveLocalAudio?: boolean
  gracePeriodMs?: number
  now?: () => number
  roomRepo?: RoomRepository
  chatRepo?: ChatRepository
  localAudioService?: Pick<LocalAudioService, 'exportRoomAssets' | 'restoreRoomAssets' | 'pruneOrphanAssetDirs'>
  registerRefMediaMids?: typeof defaultMusicProvider.registerRefMediaMids
  scheduleDeletion?: typeof defaultScheduleDeletion
  estimateCurrentTime?: typeof defaultEstimateCurrentTime
  /** Register as the global dirty-state notifier (true for production singleton). */
  bindGlobalNotifier?: boolean
}

export interface RoomPersistenceLoadResult {
  restoredRooms: number
  expiredRooms: number
  restoredAssets: number
  prunedLocalTrackRooms: number
  usedBackup: boolean
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  let attempt = 0
  for (;;) {
    try {
      await rename(src, dest)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      attempt += 1
      if (!code || !WINDOWS_RENAME_RETRY_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAY_MS * attempt))
    }
  }
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath)
  await mkdir(dir, { recursive: true, mode: 0o750 })
  const tmpPath = `${targetPath}.tmp`
  const handle = await open(tmpPath, 'w', 0o600)
  try {
    await handle.writeFile(content, 'utf-8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await renameWithRetry(tmpPath, targetPath)
}

async function readSnapshotFile(filePath: string): Promise<{ status: 'missing' } | { status: 'ok'; data: RoomSnapshotFile } | { status: 'corrupt'; error: unknown }> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (error) {
    if (isEnoent(error)) return { status: 'missing' }
    return { status: 'corrupt', error }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    const validated = roomSnapshotFileSchema.parse(parsed)
    return { status: 'ok', data: validated }
  } catch (error) {
    return { status: 'corrupt', error }
  }
}

export class RoomPersistenceService {
  readonly enabled: boolean
  readonly snapshotPath: string
  readonly backupPath: string
  readonly debounceMs: number
  readonly preserveLocalAudio: boolean
  private readonly gracePeriodMs: number
  private readonly now: () => number
  private readonly roomRepo: RoomRepository
  private readonly chatRepo: ChatRepository
  private readonly localAudio: Pick<LocalAudioService, 'exportRoomAssets' | 'restoreRoomAssets' | 'pruneOrphanAssetDirs'>
  private readonly registerRefMediaMids: typeof defaultMusicProvider.registerRefMediaMids
  private readonly scheduleDeletion: typeof defaultScheduleDeletion
  private readonly estimateCurrentTime: typeof defaultEstimateCurrentTime
  private readonly bindGlobalNotifier: boolean

  private started = false
  private acceptingMarks = false
  private dirty = false
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private writeChain: Promise<void> = Promise.resolve()

  constructor(options: RoomPersistenceOptions = {}) {
    this.enabled = options.enabled ?? config.roomPersistence.enabled
    this.snapshotPath = path.resolve(options.snapshotPath ?? config.roomPersistence.snapshotPath)
    this.backupPath = `${this.snapshotPath}.bak`
    this.debounceMs = options.debounceMs ?? config.roomPersistence.debounceMs
    this.preserveLocalAudio = options.preserveLocalAudio ?? config.roomPersistence.preserveLocalAudio
    this.gracePeriodMs = options.gracePeriodMs ?? config.room.gracePeriodMs
    this.now = options.now ?? (() => Date.now())
    this.roomRepo = options.roomRepo ?? defaultRoomRepo
    this.chatRepo = options.chatRepo ?? defaultChatRepo
    this.localAudio = options.localAudioService ?? defaultLocalAudioService
    this.registerRefMediaMids = options.registerRefMediaMids ?? ((refs) => defaultMusicProvider.registerRefMediaMids(refs))
    this.scheduleDeletion = options.scheduleDeletion ?? defaultScheduleDeletion
    this.estimateCurrentTime = options.estimateCurrentTime ?? defaultEstimateCurrentTime
    this.bindGlobalNotifier = options.bindGlobalNotifier ?? false
  }

  markDirty(immediate = false): void {
    if (!this.enabled || !this.started || !this.acceptingMarks) return
    this.dirty = true
    if (immediate) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      this.enqueueWrite()
      return
    }
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.dirty && this.acceptingMarks) {
        this.enqueueWrite()
      }
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }

  private buildSnapshot(): RoomSnapshotFile {
    const rooms = []
    for (const room of this.roomRepo.getAll().values()) {
      const chatHistory = this.chatRepo.getHistory(room.id)
      const localAssets = this.preserveLocalAudio ? this.localAudio.exportRoomAssets(room.id) : []
      const estimatedTime = room.currentTrack ? this.estimateCurrentTime(room.id) : 0
      rooms.push(serializeRoomRecord(room, chatHistory, localAssets, estimatedTime))
    }
    return {
      version: ROOM_SNAPSHOT_VERSION,
      savedAt: this.now(),
      rooms,
    }
  }

  private async persistSnapshotNow(): Promise<void> {
    const snapshot = this.buildSnapshot()
    const payload = JSON.stringify(snapshot, null, 2)

    // Preserve previous valid primary snapshot as .bak before replacing it.
    try {
      const existing = await readFile(this.snapshotPath, 'utf-8')
      // Only rotate into .bak if the existing primary file is valid JSON.
      JSON.parse(existing)
      await writeFileAtomic(this.backupPath, existing)
    } catch (error) {
      if (!isEnoent(error)) {
        logger.warn('Skipped rotating corrupt primary room snapshot into backup', {
          snapshotPath: this.snapshotPath,
          error: String(error),
        })
      }
    }

    await writeFileAtomic(this.snapshotPath, payload)
  }

  private enqueueWrite(): Promise<void> {
    const run = async (): Promise<void> => {
      if (!this.dirty) return
      this.dirty = false
      try {
        await this.persistSnapshotNow()
      } catch (error) {
        logger.error('Failed to persist room snapshot', error, { snapshotPath: this.snapshotPath })
      }
      // If more mutations arrived while writing, drain once more.
      if (this.dirty && this.acceptingMarks) {
        await run()
      }
    }
    this.writeChain = this.writeChain.then(run, run)
    return this.writeChain
  }

  async flush(): Promise<void> {
    if (!this.enabled || !this.started) return
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.dirty) {
      await this.enqueueWrite()
    } else {
      await this.writeChain
    }
  }

  async load(io?: TypedServer): Promise<RoomPersistenceLoadResult> {
    if (!this.enabled) {
      logger.info('Room persistence is disabled (ROOM_PERSISTENCE_ENABLED=false)')
      return { restoredRooms: 0, expiredRooms: 0, restoredAssets: 0, prunedLocalTrackRooms: 0, usedBackup: false }
    }

    const dir = path.dirname(this.snapshotPath)
    await mkdir(dir, { recursive: true, mode: 0o750 })
    // Clean stale tmp files left behind by an abrupt crash.
    await rm(`${this.snapshotPath}.tmp`, { force: true }).catch(() => undefined)
    await rm(`${this.backupPath}.tmp`, { force: true }).catch(() => undefined)

    const primary = await readSnapshotFile(this.snapshotPath)
    let snapshot: RoomSnapshotFile | null = null
    let usedBackup = false

    if (primary.status === 'ok') {
      snapshot = primary.data
    } else {
      const backup = await readSnapshotFile(this.backupPath)
      if (backup.status === 'ok') {
        snapshot = backup.data
        usedBackup = true
        logger.warn('Primary room snapshot unavailable or corrupt; recovered from backup', {
          snapshotPath: this.snapshotPath,
          primaryStatus: primary.status,
        })
      } else if (primary.status === 'corrupt' || backup.status === 'corrupt') {
        // Both primary and backup are corrupt/unreadable: fail loudly without
        // starting periodic writes so we never overwrite recoverable disk data.
        const detail =
          primary.status === 'corrupt'
            ? primary.error
            : backup.status === 'corrupt'
              ? backup.error
              : new Error('Unknown snapshot corruption')
        logger.error('Both primary and backup room snapshots are corrupt; refusing to overwrite', detail, {
          snapshotPath: this.snapshotPath,
          backupPath: this.backupPath,
        })
        throw new Error(`Room persistence snapshot is corrupt: ${this.snapshotPath}`)
      }
    }

    const bootNow = this.now()
    let restoredRooms = 0
    let expiredRooms = 0
    let restoredAssets = 0
    let prunedLocalTrackRooms = 0
    const validAssetsByRoom = new Map<string, Set<string>>()

    if (snapshot) {
      for (const record of snapshot.rooms) {
        const room = deserializeRoomData(record.room, bootNow)
        const deadline = computeRoomExpiration(room, this.gracePeriodMs)
        if (deadline !== null && deadline <= bootNow) {
          expiredRooms += 1
          continue
        }

        let validAssetIds = new Set<string>()
        if (this.preserveLocalAudio && record.localAudioAssets && record.localAudioAssets.length > 0) {
          validAssetIds = await this.localAudio.restoreRoomAssets(room.id, record.localAudioAssets)
          restoredAssets += validAssetIds.size
        }
        validAssetsByRoom.set(room.id, validAssetIds)

        if (pruneMissingLocalTracks(room, validAssetIds)) {
          prunedLocalTrackRooms += 1
        }

        this.roomRepo.set(room.id, room)
        this.chatRepo.setHistory(room.id, record.chatHistory)
        if (room.defaultQueue.length > 0) {
          this.registerRefMediaMids(room.defaultQueue)
        }
        this.scheduleDeletion(room.id, io, bootNow)
        restoredRooms += 1
      }
    }

    if (this.preserveLocalAudio) {
      await this.localAudio.pruneOrphanAssetDirs(validAssetsByRoom)
    }

    this.started = true
    this.acceptingMarks = true
    if (this.bindGlobalNotifier) {
      setRoomPersistenceNotifier((immediate) => this.markDirty(immediate))
    }

    // Rewrite snapshot if we recovered from backup, dropped expired rooms, or pruned missing local assets.
    if (usedBackup || expiredRooms > 0 || prunedLocalTrackRooms > 0) {
      this.markDirty(true)
      await this.flush()
    }

    logger.info(
      `Room persistence loaded: ${restoredRooms} restored, ${expiredRooms} expired, ${restoredAssets} local assets` +
        (usedBackup ? ' (recovered from backup)' : ''),
      { snapshotPath: this.snapshotPath },
    )

    return { restoredRooms, expiredRooms, restoredAssets, prunedLocalTrackRooms, usedBackup }
  }

  /**
   * Freeze further mutation notifications (so socket disconnects during io.close()
   * do not overwrite online-room state) and flush one final authoritative snapshot.
   */
  async shutdown(): Promise<void> {
    if (!this.enabled || !this.started) return
    this.acceptingMarks = false
    if (this.bindGlobalNotifier) {
      setRoomPersistenceNotifier(null)
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.dirty = true
    await this.enqueueWrite()
    this.started = false
  }
}

export const roomPersistenceService = new RoomPersistenceService({
  bindGlobalNotifier: true,
})
