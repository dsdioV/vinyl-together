import type { MusicSource, MyPlatformAuth, PlatformAuthStatus } from '@music-together/shared'

/** Full platform display names (used in dialogs, titles, descriptions) */
export const PLATFORM_LABELS: Record<MusicSource, string> = {
  netease: '网易云音乐',
  tencent: 'QQ 音乐',
  kugou: '酷狗音乐',
  bilibili: '哔哩哔哩',
  bandcamp: 'Bandcamp',
  youtube: 'YouTube',
}

/** Short platform labels (used in compact UI like tabs) */
export const PLATFORM_SHORT_LABELS: Record<MusicSource, string> = {
  netease: '网易云',
  tencent: 'QQ 音乐',
  kugou: '酷狗',
  bilibili: 'Bilibili',
  bandcamp: 'Bandcamp',
  youtube: 'YouTube',
}

/** Tab highlight colors per platform */
export const PLATFORM_COLORS: Record<MusicSource, string> = {
  netease: 'data-[state=active]:text-red-500',
  tencent: 'data-[state=active]:text-green-500',
  kugou: 'data-[state=active]:text-blue-500',
  bilibili: 'data-[state=active]:text-[#F45A8D]',
  bandcamp: 'data-[state=active]:text-[#1DA0C3]',
  youtube: 'data-[state=active]:text-[#FF0033]',
}

/** Active platform selector styles */
export const PLATFORM_ACTIVE: Record<MusicSource, string> = {
  netease: 'bg-red-500/15',
  tencent: 'bg-green-500/15',
  kugou: 'bg-blue-500/15',
  bilibili: 'bg-[#F45A8D]/15',
  bandcamp: 'bg-[#1DA0C3]/15',
  youtube: 'bg-[#FF0033]/15',
}

/** Active platform text color */
export const PLATFORM_TEXT: Record<MusicSource, string> = {
  netease: 'text-red-500',
  tencent: 'text-green-500',
  kugou: 'text-blue-500',
  bilibili: 'text-[#F45A8D]',
  bandcamp: 'text-[#1DA0C3]',
  youtube: 'text-[#FF0033]',
}

/** VIP level display labels (Netease vipType values) */
export const VIP_LABELS: Record<number, string> = {
  0: '',
  1: 'VIP',
  10: '黑胶VIP',
  11: '黑胶VIP',
}

/** Find a platform's auth status from the room-wide status list */
export function getPlatformStatus(
  platform: MusicSource,
  statusList: PlatformAuthStatus[],
): PlatformAuthStatus | undefined {
  return statusList.find((s) => s.platform === platform)
}

/** Find the current user's auth status for a platform */
export function getMyPlatformStatus(platform: MusicSource, myStatusList: MyPlatformAuth[]): MyPlatformAuth | undefined {
  return myStatusList.find((s) => s.platform === platform)
}
