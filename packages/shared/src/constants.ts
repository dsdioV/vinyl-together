export const LIMITS = {
  ROOM_PASSWORD_MAX_LENGTH: 32,
  ROOM_NAME_MAX_LENGTH: 30,
  /** 自定义房间号长度 */
  ROOM_ID_CUSTOM_MIN_LENGTH: 4,
  ROOM_ID_CUSTOM_MAX_LENGTH: 10,
  NICKNAME_MAX_LENGTH: 20,
  CHAT_CONTENT_MAX_LENGTH: 500,
  CHAT_HISTORY_MAX: 200,
  CHAT_RATE_LIMIT_PER_SECOND: 5,
  QUEUE_MAX_SIZE: 1_000,
  QUEUE_BATCH_MAX_SIZE: 1_000,
  /** 默认播放列表的固定歌曲上限（65536 为实际不可达的防滥用上限） */
  DEFAULT_QUEUE_MAX_SIZE: 65_536,
  /** 新建房间时主队列默认上限（房主可在设置中调整） */
  QUEUE_MAX_SIZE_DEFAULT: 1_000,
  /** 主队列上限可设置的最小值 */
  QUEUE_MAX_SIZE_MIN: 10,
  /** 主队列上限可设置的最大值 */
  QUEUE_MAX_SIZE_MAX: 8_192,
  SEARCH_KEYWORD_MAX_LENGTH: 500,
  SEARCH_PAGE_SIZE_MAX: 50,
  SEARCH_PAGE_MAX: 100,
  /** 单个外部歌单读取与全量搜索最多支持的歌曲数 */
  PLAYLIST_SEARCH_MAX_TRACKS: 10_000,
  /** 歌单内搜索固定分页大小 */
  PLAYLIST_SEARCH_PAGE_SIZE: 50,
  /** 10,000 首歌按每页 50 首时的最后一页 */
  PLAYLIST_SEARCH_PAGE_MAX: 200,
  PLAYLIST_ID_MAX_LENGTH: 200,
  PLAYED_HISTORY_MAX_SIZE: 200,
  /** 持久化房间无人自动清理上限（小时） */
  PERSISTENT_TTL_MAX_HOURS: 168,
} as const

/** 外部歌单（Spotify / Apple Music）单次解析最多返回的曲目数 */
export const EXTERNAL_PLAYLIST_MAX_TRACKS = 200

/** 外部曲目跨平台匹配单次批量请求的最多曲目数 */
export const EXTERNAL_PLAYLIST_MATCH_BATCH_MAX = 10

export const TIMING = {
  ROOM_GRACE_PERIOD_MS: 60_000,
  PLAYER_NEXT_DEBOUNCE_MS: 500,
  VOTE_TIMEOUT_MS: 30_000,
} as const

/** 投票通过率默认值与边界 */
export const VOTE = {
  DEFAULT_THRESHOLD: 0.67,
  THRESHOLD_MIN: 0.01,
  THRESHOLD_MAX: 1,
} as const

/** QR code login status codes (shared between client polling and server responses) */
export const QR_STATUS = {
  EXPIRED: 800,
  WAITING_SCAN: 801,
  SCANNED: 802,
  SUCCESS: 803,
} as const

/** QR code polling timing */
export const QR_TIMING = {
  POLL_INTERVAL_MS: 2_000,
  SUCCESS_CLOSE_DELAY_MS: 1_000,
} as const

/** NTP clock synchronisation constants */
export const NTP = {
  /** Fast sampling interval during initial calibration (ms) */
  INITIAL_INTERVAL_MS: 50,
  /** Steady-state heartbeat interval after initial calibration (ms) */
  STEADY_STATE_INTERVAL_MS: 5_000,
  /** Number of rapid samples to collect during initial calibration */
  MAX_INITIAL_SAMPLES: 20,
  /** Maximum stored measurements (sliding window) */
  MAX_MEASUREMENTS: 60,
  /** Minimum scheduling delay for scheduled execution (ms) */
  MIN_SCHEDULE_DELAY_MS: 300,
  /** Maximum scheduling delay cap (ms) */
  MAX_SCHEDULE_DELAY_MS: 3_000,
} as const
