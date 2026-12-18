import { useAlbumCoverUrl } from '@/hooks/useAlbumCoverUrl'
import { getActiveBackgroundImage, getGradientMeta, toCssBackgroundImage } from '@/lib/appearance'
import { useSettingsStore } from '@/stores/settingsStore'
import { BackgroundRender } from '@applemusic-like-lyrics/react'
import { useMemo } from 'react'

const FULL_SIZE_STYLE = { width: '100%', height: '100%' } as const

interface BackgroundLayerProps {
  /**
   * page：首页大厅，在主题底色上叠加自定义背景并加主题色柔化遮罩，保证界面可读；
   * stage：房间播放页，承载专辑流体 / 渐变 / 图片 / 纯色舞台背景。
   */
  variant: 'page' | 'stage'
}

/**
 * 全局背景层（绝对定位、不拦截交互）。
 * 页面的根容器需开启 `relative isolate`，内容层使用 `relative z-10`。
 */
export function BackgroundLayer({ variant }: BackgroundLayerProps) {
  const mode = useSettingsStore((s) => s.backgroundMode)
  const gradientId = useSettingsStore((s) => s.backgroundGradient)
  const solidColor = useSettingsStore((s) => s.backgroundColor)
  const blur = useSettingsStore((s) => s.backgroundBlur)
  const overlay = useSettingsStore((s) => s.backgroundOverlay)
  const image = useSettingsStore((s) => getActiveBackgroundImage(s))
  const bgFps = useSettingsStore((s) => s.bgFps)
  const bgFlowSpeed = useSettingsStore((s) => s.bgFlowSpeed)
  const bgRenderScale = useSettingsStore((s) => s.bgRenderScale)
  const coverUrl = useAlbumCoverUrl()
  // 上传图片可能是数 MB 的 data URL；只在图片变化时转义一次，拖动模糊/遮罩不应重复处理
  const imageCss = useMemo(() => (image ? toCssBackgroundImage(image) : undefined), [image])

  const baseClass = 'pointer-events-none absolute inset-0 z-0 select-none overflow-hidden'
  const gradient = getGradientMeta(gradientId)

  if (variant === 'page') {
    if (mode === 'album') return null

    return (
      <div aria-hidden="true" data-background-layer="page" className={baseClass}>
        {mode === 'gradient' && (
          <>
            <div className="absolute inset-0" style={{ background: gradient.css }} />
            <div className="absolute inset-0 bg-background/65" />
          </>
        )}
        {mode === 'image' && image && (
          <>
            <div
              className="absolute -inset-10 scale-[1.03] bg-cover bg-center bg-no-repeat"
              style={{
                backgroundImage: imageCss,
                filter: `blur(${blur}px)`,
              }}
            />
            <div className="absolute inset-0 bg-background/68" />
          </>
        )}
        {mode === 'solid' && (
          <>
            <div className="absolute inset-0" style={{ backgroundColor: solidColor }} />
            <div className="absolute inset-0 bg-background/60" />
          </>
        )}
      </div>
    )
  }

  // ---- stage（房间播放页） ----
  if (mode === 'album') {
    if (!coverUrl) return null
    return (
      <div aria-hidden="true" data-background-layer="stage" className={`${baseClass} bg-black`}>
        <div className="absolute inset-0 opacity-80 saturate-[1.3]">
          <BackgroundRender
            album={coverUrl}
            playing
            fps={bgFps}
            flowSpeed={bgFlowSpeed}
            renderScale={bgRenderScale}
            style={FULL_SIZE_STYLE}
          />
        </div>
        <div className="absolute inset-0 bg-black/15" />
      </div>
    )
  }

  if (mode === 'gradient') {
    return (
      <div aria-hidden="true" data-background-layer="stage" className={baseClass}>
        <div className="absolute inset-0" style={{ background: gradient.css }} />
      </div>
    )
  }

  if (mode === 'image') {
    if (!image) return null
    return (
      <div aria-hidden="true" data-background-layer="stage" className={`${baseClass} bg-black`}>
        <div
          className="absolute -inset-10 bg-cover bg-center bg-no-repeat"
          style={{
            backgroundImage: imageCss,
            filter: `blur(${blur}px)`,
          }}
        />
        <div className="absolute inset-0 bg-black" style={{ opacity: overlay / 100 }} />
      </div>
    )
  }

  return (
    <div aria-hidden="true" data-background-layer="stage" className={baseClass}>
      <div className="absolute inset-0" style={{ backgroundColor: solidColor }} />
    </div>
  )
}
