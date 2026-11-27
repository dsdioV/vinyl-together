import { EVENTS, QR_STATUS } from '@music-together/shared'
import type { MusicSource } from '@music-together/shared'
import * as authService from '../services/authService.js'
import { AUTH_PROVIDERS } from '../services/authProvider.js'
import { roomRepo } from '../repositories/roomRepository.js'
import { logger } from '../utils/logger.js'
import type { TypedServer, TypedSocket } from '../middleware/types.js'

/** 获取 socket 对应的房间映射（roomId + persistent userId） */
function getSocketMapping(socketId: string) {
  return roomRepo.getSocketMapping(socketId) ?? null
}

/** 支持 QR 扫码登录的平台集合 */
const QR_PLATFORMS = new Set<MusicSource>(['netease', 'kugou', 'tencent'])

/** 支持 Cookie 登录的平台集合 */
const VALID_PLATFORMS = new Set<MusicSource>(['netease', 'tencent', 'kugou'])

/**
 * 这些平台的 `getUserInfo` 返回 `expired` 时语义**可靠**（凭证确实已失效），
 * 可以据此拒收凭证并把状态标记为「登录已过期」。
 *
 * - `netease`：`login_status` 拿不到 profile 说明 Cookie 失效（既有行为）。
 * - `tencent`：`GetLoginUserInfo` 返回明确鉴权失败码 1000/104400/104401。
 *
 * 酷狗不在其中：它把「VIP 接口没返回数据」也报成 expired，那是不可靠信号。
 */
const EXPIRY_IS_DEFINITIVE = new Set<MusicSource>(['netease', 'tencent'])

export function registerAuthController(io: TypedServer, socket: TypedSocket) {
  // 防止同一 QR 会话重复处理 803 成功状态
  let qrSuccessHandled = false

  // -------------------------------------------------------------------------
  // QR 扫码登录（所有平台统一处理）
  // -------------------------------------------------------------------------

  socket.on(EVENTS.AUTH_REQUEST_QR, async (data) => {
    qrSuccessHandled = false
    try {
      const platform = data?.platform
      if (!platform || !QR_PLATFORMS.has(platform)) {
        socket.emit(EVENTS.AUTH_QR_STATUS, { status: QR_STATUS.EXPIRED, message: '暂不支持该平台扫码登录' })
        return
      }

      const provider = AUTH_PROVIDERS[platform as Exclude<MusicSource, 'bilibili' | 'bandcamp' | 'youtube'>]
      const result = await provider.generateQrCode()

      if (!result) {
        socket.emit(EVENTS.AUTH_QR_STATUS, { status: QR_STATUS.EXPIRED, message: '生成二维码失败，请重试' })
        return
      }

      socket.emit(EVENTS.AUTH_QR_GENERATED, { key: result.key, qrimg: result.qrimg })
    } catch (err) {
      logger.error('AUTH_REQUEST_QR error', err, { socketId: socket.id })
      socket.emit(EVENTS.AUTH_QR_STATUS, { status: QR_STATUS.EXPIRED, message: '请求失败，请重试' })
    }
  })

  socket.on(EVENTS.AUTH_CHECK_QR, async (data) => {
    try {
      if (!data?.key) {
        socket.emit(EVENTS.AUTH_QR_STATUS, { status: QR_STATUS.EXPIRED, message: '缺少二维码 key' })
        return
      }

      const platform = data.platform
      if (!platform || !QR_PLATFORMS.has(platform)) {
        logger.warn('AUTH_CHECK_QR: invalid or missing platform', { platform })
        return
      }

      const provider = AUTH_PROVIDERS[platform as Exclude<MusicSource, 'bilibili' | 'bandcamp' | 'youtube'>]
      const result = await provider.checkQrStatus(data.key)

      socket.emit(EVENTS.AUTH_QR_STATUS, { status: result.status, message: result.message })

      // 登录成功：验证 cookie 并加入池（防止重复 803）
      if (result.status === QR_STATUS.SUCCESS && result.cookie && !qrSuccessHandled) {
        qrSuccessHandled = true

        // 与手动 Cookie 路径保持一致：临时错误重试一次。
        // 二维码是一次性的，这里若不重试，用户扫码授权成功后仍会看到失败，
        // 且没有第二次机会（只能重新生成二维码）。
        let infoResult = await provider.getUserInfo(result.cookie)
        if (!infoResult.ok && infoResult.reason === 'error') {
          logger.info(`${platform} QR getUserInfo failed (error), retrying once...`)
          await new Promise((r) => setTimeout(r, 1500))
          infoResult = await provider.getUserInfo(result.cookie)
        }

        if (infoResult.ok) {
          const userInfo = infoResult.data
          const mapping = getSocketMapping(socket.id)
          if (mapping) {
            const qrCookie = userInfo.refreshedCookie ?? result.cookie
            authService.addCookie(
              mapping.roomId,
              platform,
              mapping.userId,
              qrCookie,
              userInfo.nickname,
              userInfo.vipType,
              userInfo.credentialVerified,
            )
            broadcastAuthStatus(io, socket, mapping)
            socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
              success: true,
              message: `已登录为 ${userInfo.nickname}`,
              platform,
              cookie: qrCookie,
              credentialVerified: userInfo.credentialVerified,
            })
            logger.info(`${platform} QR login success: ${userInfo.nickname} (vipType=${userInfo.vipType})`)
          } else {
            // socket 尚未加入房间：此时无法写入房间 Cookie 池，
            // 必须明确告知失败，否则前端会显示「已登录」而实际什么都没发生。
            socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
              success: false,
              message: '登录成功，但当前未加入房间，请进入房间后重新登录',
              platform,
              reason: 'error',
            })
            logger.warn(`${platform} QR login succeeded but socket has no room mapping`, { socketId: socket.id })
          }
        } else {
          socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
            success: false,
            message: '登录成功但无法获取用户信息',
            platform,
            reason: infoResult.reason,
          })
        }
      }
    } catch (err) {
      logger.error('AUTH_CHECK_QR error', err, { socketId: socket.id })
      socket.emit(EVENTS.AUTH_QR_STATUS, { status: QR_STATUS.EXPIRED, message: '检查登录状态失败，请重试' })
    }
  })

  // -------------------------------------------------------------------------
  // 手动 Cookie 登录（同时用于 localStorage 自动恢复）
  // 策略模式：所有平台统一流程 — getUserInfo → 重试 → 成功/失败处理
  // -------------------------------------------------------------------------

  socket.on(EVENTS.AUTH_SET_COOKIE, async (data) => {
    try {
      if (
        !data?.platform ||
        !VALID_PLATFORMS.has(data.platform) ||
        !data?.cookie ||
        typeof data.cookie !== 'string' ||
        data.cookie.length > 8000
      ) {
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: false,
          message: '参数不完整',
        })
        return
      }

      const { platform, cookie } = data
      const mapping = getSocketMapping(socket.id)
      const roomId = mapping?.roomId ?? null

      // Fast path: cookie 已在房间池中，跳过验证
      if (mapping && roomId && authService.hasCookie(roomId, platform, cookie)) {
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: true,
          message: 'Cookie 已生效',
          platform,
          cookie,
        })
        broadcastAuthStatus(io, socket, mapping)
        return
      }

      // 通用验证流程：getUserInfo + 1 次重试
      const provider = AUTH_PROVIDERS[platform as Exclude<MusicSource, 'bilibili' | 'bandcamp' | 'youtube'>]
      let infoResult = await provider.getUserInfo(cookie)
      if (!infoResult.ok) {
        logger.info(`${platform} getUserInfo failed (${infoResult.reason}), retrying once...`)
        await new Promise((r) => setTimeout(r, 1500))
        infoResult = await provider.getUserInfo(cookie)
      }

      if (infoResult.ok) {
        const userInfo = infoResult.data
        // 服务端可能在校验过程中续期了凭证（QQ musickey）。续期结果必须回传，
        // 否则客户端会一直持有旧 Cookie，下一次进房仍拿失效凭证来试探。
        const effectiveCookie = userInfo.refreshedCookie ?? cookie
        if (mapping && mapping.roomId) {
          authService.addCookie(
            mapping.roomId,
            platform,
            mapping.userId,
            effectiveCookie,
            userInfo.nickname,
            userInfo.vipType,
            userInfo.credentialVerified,
          )
        }
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: true,
          message: `已登录为 ${userInfo.nickname}`,
          platform,
          cookie: effectiveCookie,
          // 凭证未被上游确认时如实告知，UI 不把它显示成「完全正常」
          credentialVerified: userInfo.credentialVerified,
        })
      } else if (infoResult.reason === 'expired' && EXPIRY_IS_DEFINITIVE.has(platform)) {
        // 只对「expired 语义可靠」的平台拒收凭证。
        //
        // 旧实现仅对网易云拒收，QQ 音乐走「验证失败也保存」的兜底分支。这对 QQ 是
        // 致命的：vip_login_base 对失效凭证静默返回全零，于是过期凭证被当成
        // 「已登录的非 VIP 用户」写进池子——用户看到名字旁没有 VIP 徽章、点 VIP
        // 歌曲失败，却完全不知道是登录过期。现在 QQ 改成用 GetLoginUserInfo 探针，
        // 只有明确鉴权失败码才返回 expired，可以安全拒收。
        //
        // 酷狗**不在此列**：它的 getUserInfo 在「VIP 接口没返回数据」时就返回
        // expired（kugouAuthService.ts），那正是本次认定的不可靠信号。保留原有的
        // 「验证失败也保存」兜底，避免把可用的酷狗凭证误判掉。
        if (mapping) {
          authService.markCredentialExpired(mapping.roomId, platform, mapping.userId)
        }
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: false,
          message: '登录凭证已过期，请重新扫码登录',
          platform,
          reason: 'expired',
        })
        if (mapping) broadcastAuthStatus(io, socket, mapping)
        return
      } else if (platform === 'kugou' && infoResult.reason === 'no_token') {
        // 酷狗：缺少 token/userid 的 cookie 无法播放，拒绝保存并引导扫码登录
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: false,
          message: '酷狗需要 token 和 userid，请使用扫码登录而非手动输入 Cookie',
          platform,
          reason: 'no_token',
        })
      } else if (platform === 'tencent') {
        // QQ 音乐：既未确认有效、也未明确过期（网络/风控）。不再把它当成成功登录
        // 写进池子并宣称「已登录」——那正是误导用户的老行为。保留 Cookie 以便
        // 用户手动重试，但如实报告状态。
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: false,
          message: '暂时无法验证 QQ 音乐登录状态，请稍后重试或重新扫码',
          platform,
          reason: 'error',
        })
      } else {
        // 酷狗：验证失败也保存（可能是 API 变动，播放时可能仍有效）
        if (mapping && mapping.roomId) {
          authService.addCookie(mapping.roomId, platform, mapping.userId, cookie, '手动登录', 0)
        }
        socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
          success: true,
          message: 'Cookie 已保存（验证失败，播放时生效）',
          platform,
          cookie,
        })
      }

      if (mapping) {
        broadcastAuthStatus(io, socket, mapping)
      }
    } catch (err) {
      logger.error('AUTH_SET_COOKIE error', err, { socketId: socket.id })
      socket.emit(EVENTS.AUTH_SET_COOKIE_RESULT, {
        success: false,
        message: '设置 Cookie 失败，请重试',
        reason: 'error',
      })
    }
  })

  // -------------------------------------------------------------------------
  // 登出
  // -------------------------------------------------------------------------

  socket.on(EVENTS.AUTH_LOGOUT, (data) => {
    try {
      if (!data?.platform) return
      const mapping = getSocketMapping(socket.id)
      if (mapping) {
        authService.removeCookie(mapping.roomId, data.platform, mapping.userId)
        broadcastAuthStatus(io, socket, mapping)
      }
    } catch (err) {
      logger.error('AUTH_LOGOUT handler error', err, { socketId: socket.id })
    }
  })

  // -------------------------------------------------------------------------
  // 拉取当前认证状态（覆盖延迟挂载场景）
  // -------------------------------------------------------------------------

  socket.on(EVENTS.AUTH_GET_STATUS, () => {
    try {
      const mapping = getSocketMapping(socket.id)
      if (mapping) {
        broadcastAuthStatus(io, socket, mapping)
      }
    } catch (err) {
      logger.error('AUTH_GET_STATUS handler error', err, { socketId: socket.id })
    }
  })

  // NOTE: No disconnect handler — cookies stay in the room pool
  // until the room itself is destroyed (see roomService.scheduleDeletion).
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * 广播认证状态（房间级作用域，非全局）
 * 向请求用户发送个人状态 + 向房间广播聚合状态
 */
function broadcastAuthStatus(io: TypedServer, socket: TypedSocket, mapping: { roomId: string; userId: string }) {
  socket.emit(EVENTS.AUTH_MY_STATUS, authService.getUserAuthStatus(mapping.userId, mapping.roomId))
  io.to(mapping.roomId).emit(EVENTS.AUTH_STATUS_UPDATE, authService.getAllPlatformStatus(mapping.roomId))
}
