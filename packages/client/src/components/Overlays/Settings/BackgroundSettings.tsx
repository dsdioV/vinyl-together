import { useEffect, useRef, useState } from 'react'
import {
  Check,
  Disc3,
  Image as ImageIcon,
  ImageOff,
  Loader2,
  PaintBucket,
  Sparkles,
  Trash2,
  Upload,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Slider } from '@/components/ui/slider'
import {
  BACKGROUND_BLUR_RANGE,
  BACKGROUND_OVERLAY_RANGE,
  GRADIENTS,
  SOLID_COLOR_PRESETS,
  getActiveBackgroundImage,
  getReadableTextColor,
  normalizeBackgroundImageUrl,
  normalizeHexColor,
  validateBackgroundImageFile,
  type BackgroundMode,
} from '@/lib/appearance'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/settingsStore'
import { SettingRow } from './SettingRow'

const MODE_OPTIONS: readonly {
  value: BackgroundMode
  label: string
  description: string
  icon: LucideIcon
}[] = [
  { value: 'album', label: '专辑流体', description: '随当前封面流动', icon: Disc3 },
  { value: 'gradient', label: '渐变', description: '精选氛围渐变', icon: Sparkles },
  { value: 'image', label: '图片', description: '上传或粘贴链接', icon: ImageIcon },
  { value: 'solid', label: '纯色', description: '自定义底色', icon: PaintBucket },
]

const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp'

function AlbumBackgroundSettings() {
  const s = useSettingsStore()

  return (
    <div className="rounded-xl border border-border/70 bg-card/40 px-4">
      <SettingRow
        label="帧率"
        description="更高帧率更流畅，但消耗更多性能"
        onReset={s.bgFps !== s.bgFpsDefault ? s.resetBgFps : undefined}
      >
        <Select value={String(s.bgFps)} onValueChange={(v) => s.setBgFps(parseInt(v, 10))}>
          <SelectTrigger className="w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="15">15 FPS</SelectItem>
            <SelectItem value="30">30 FPS</SelectItem>
            <SelectItem value="60">60 FPS</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>

      <Separator className="opacity-60" />

      <SettingRow
        label="流动速度"
        description={`当前: ${s.bgFlowSpeed.toFixed(1)}`}
        onReset={s.bgFlowSpeed !== s.bgFlowSpeedDefault ? s.resetBgFlowSpeed : undefined}
      >
        <Slider
          value={[s.bgFlowSpeed * 10]}
          min={5}
          max={50}
          step={5}
          onValueChange={(v) => s.setBgFlowSpeed(v[0] / 10)}
          className="w-32"
        />
      </SettingRow>

      <Separator className="opacity-60" />

      <SettingRow
        label="渲染精度"
        description="更低精度更省性能"
        onReset={s.bgRenderScale !== s.bgRenderScaleDefault ? s.resetBgRenderScale : undefined}
      >
        <Select value={String(s.bgRenderScale)} onValueChange={(v) => s.setBgRenderScale(parseFloat(v))}>
          <SelectTrigger className="w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="0.25">25%</SelectItem>
            <SelectItem value="0.5">50%</SelectItem>
            <SelectItem value="0.75">75%</SelectItem>
            <SelectItem value="1">100%</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>

      <p className="border-t border-border/60 py-3 text-[11px] leading-relaxed text-muted-foreground">
        专辑流体仅在有歌曲封面的房间播放页渲染；首页无正在播放曲目时使用主题底色。以上渲染参数仅影响当前浏览器。
      </p>
    </div>
  )
}

function GradientSettings() {
  const gradientId = useSettingsStore((s) => s.backgroundGradient)
  const setGradient = useSettingsStore((s) => s.setBackgroundGradient)

  return (
    <div role="radiogroup" aria-label="渐变背景" className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      {GRADIENTS.map((gradient) => {
        const active = gradient.id === gradientId
        return (
          <button
            key={gradient.id}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={`${gradient.name}渐变背景`}
            onClick={() => setGradient(gradient.id)}
            className={cn(
              'group overflow-hidden rounded-xl border bg-card text-left transition-all duration-200 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none',
              active
                ? 'border-primary shadow-sm ring-2 ring-primary/30'
                : 'border-border/80 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-sm',
            )}
          >
            <span className="relative block h-16 w-full" style={{ background: gradient.css }}>
              {active && (
                <span className="absolute top-2 right-2 flex h-4 w-4 items-center justify-center rounded-full bg-white/90 text-black shadow-sm">
                  <Check className="h-2.5 w-2.5" strokeWidth={3.5} />
                </span>
              )}
            </span>
            <span className="block px-2.5 py-2">
              <span className="block truncate text-xs font-medium text-foreground">{gradient.name}</span>
              <span className="mt-0.5 block truncate text-[10px] text-muted-foreground">{gradient.description}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

function SolidColorSettings() {
  const color = useSettingsStore((s) => s.backgroundColor)
  const colorDefault = useSettingsStore((s) => s.backgroundColorDefault)
  const setColor = useSettingsStore((s) => s.setBackgroundColor)
  const resetColor = useSettingsStore((s) => s.resetBackgroundColor)
  const [draft, setDraft] = useState(color)

  // 预设 / 取色器 / 恢复默认等外部变化同步到输入框
  useEffect(() => {
    setDraft(color)
  }, [color])

  const draftNormalized = normalizeHexColor(draft)
  const draftInvalid = draft.trim().length > 0 && !draftNormalized
  const previewText = getReadableTextColor(color)

  const commitDraft = () => {
    const normalized = normalizeHexColor(draft)
    if (!normalized) {
      setDraft(color)
      return
    }
    setDraft(normalized)
    if (normalized !== color) setColor(normalized)
  }

  return (
    <div className="space-y-4 rounded-xl border border-border/70 bg-card/40 p-4">
      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">预设纯色</span>
          <button
            type="button"
            onClick={resetColor}
            disabled={color === colorDefault}
            className="rounded text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
          >
            恢复默认纯色
          </button>
        </div>
        <div role="group" aria-label="纯色预设" className="grid grid-cols-4 gap-2 sm:grid-cols-8">
          {SOLID_COLOR_PRESETS.map((preset) => {
            const active = preset.value.toLowerCase() === color.toLowerCase()
            return (
              <button
                key={preset.value}
                type="button"
                aria-pressed={active}
                aria-label={`${preset.name}（${preset.value}）`}
                onClick={() => {
                  setColor(preset.value)
                  setDraft(preset.value)
                }}
                className="group flex flex-col items-center gap-1.5 rounded-lg p-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span
                  className={cn(
                    'relative flex h-9 w-full items-center justify-center rounded-lg border transition-all',
                    active
                      ? 'border-primary ring-2 ring-primary/30'
                      : 'border-border/70 group-hover:scale-105 group-hover:border-primary/50',
                  )}
                  style={{ backgroundColor: preset.value }}
                >
                  {active && (
                    <Check
                      className="h-3.5 w-3.5 drop-shadow-sm"
                      style={{ color: getReadableTextColor(preset.value) }}
                      strokeWidth={3}
                    />
                  )}
                </span>
                <span className="max-w-full truncate text-[10px] text-muted-foreground">{preset.name}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div>
        <label htmlFor="appearance-custom-color" className="mb-1.5 block text-xs font-medium text-muted-foreground">
          自定义颜色
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="color"
            aria-label="使用取色器选择背景颜色"
            value={normalizeHexColor(color) ?? '#09090b'}
            onChange={(e) => {
              const normalized = normalizeHexColor(e.target.value)
              if (!normalized) return
              setDraft(normalized)
              setColor(normalized)
            }}
            className="h-9 w-12 shrink-0 cursor-pointer rounded-lg border border-input bg-transparent p-0.5"
          />
          <Input
            id="appearance-custom-color"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitDraft()
                e.currentTarget.blur()
              }
            }}
            placeholder="#09090b"
            maxLength={7}
            spellCheck={false}
            aria-invalid={draftInvalid}
            className="h-9 w-32 font-mono text-xs"
          />
          <span className={cn('text-[11px]', draftInvalid ? 'text-destructive' : 'text-muted-foreground')}>
            {draftInvalid ? '请输入 #RGB 或 #RRGGBB' : '失焦或按回车生效'}
          </span>
        </div>
      </div>

      <div
        className="flex h-16 items-center justify-between gap-3 rounded-xl border border-border/40 px-4"
        style={{ backgroundColor: color, color: previewText }}
      >
        <div className="min-w-0">
          <p className="text-sm font-semibold">背景预览</p>
          <p className="text-xs opacity-65">播放页歌词与控件会自动适配明暗</p>
        </div>
        <Disc3 className="h-6 w-6 shrink-0 opacity-65" />
      </div>
    </div>
  )
}

function ImageSettings() {
  const bgImageSource = useSettingsStore((s) => s.bgImageSource)
  const bgImageUrl = useSettingsStore((s) => s.bgImageUrl)
  const bgImageData = useSettingsStore((s) => s.bgImageData)
  const blur = useSettingsStore((s) => s.backgroundBlur)
  const blurDefault = useSettingsStore((s) => s.backgroundBlurDefault)
  const setBlur = useSettingsStore((s) => s.setBackgroundBlur)
  const resetBlur = useSettingsStore((s) => s.resetBackgroundBlur)
  const overlay = useSettingsStore((s) => s.backgroundOverlay)
  const overlayDefault = useSettingsStore((s) => s.backgroundOverlayDefault)
  const setOverlay = useSettingsStore((s) => s.setBackgroundOverlay)
  const resetOverlay = useSettingsStore((s) => s.resetBackgroundOverlay)
  const setBgImageUrl = useSettingsStore((s) => s.setBgImageUrl)
  const uploadBgImage = useSettingsStore((s) => s.uploadBgImage)
  const clearBgImage = useSettingsStore((s) => s.clearBgImage)

  const activeImage = getActiveBackgroundImage({ bgImageSource, bgImageUrl, bgImageData })
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [urlDraft, setUrlDraft] = useState(bgImageUrl)
  const [urlError, setUrlError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [imageLoadError, setImageLoadError] = useState(false)

  // 背景源被切换/清除时同步链接输入框
  useEffect(() => {
    setUrlDraft(bgImageUrl)
    setUrlError(null)
  }, [bgImageUrl])

  // 图片地址变化后重新尝试加载预览
  useEffect(() => {
    setImageLoadError(false)
  }, [activeImage])

  const handleUploadFile = async (file: File) => {
    const validationError = validateBackgroundImageFile(file)
    if (validationError) {
      toast.error(validationError)
      return
    }
    setUploading(true)
    try {
      const { persisted, applied } = await uploadBgImage(file)
      // 等待期间被移除 / 重置 / 切换，过期上传不应再弹出成功提示
      if (!applied) return
      setUrlError(null)
      toast.success(persisted ? '背景图片已应用并保存到本地' : '背景图片已应用（浏览器未允许本地保存，仅本次会话有效）')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '图片读取失败，请换一张重试')
    } finally {
      setUploading(false)
    }
  }

  const handleApplyUrl = async () => {
    const normalized = normalizeBackgroundImageUrl(urlDraft)
    if (!normalized) {
      setUrlError('请输入以 http:// 或 https:// 开头的有效图片链接')
      return
    }
    setUrlError(null)
    const ok = await setBgImageUrl(normalized)
    if (ok) {
      setUrlDraft(normalized)
      toast.success('已应用背景图片链接')
    } else {
      setUrlError('链接格式无效，请检查后重试')
    }
  }

  const handleRemove = async () => {
    await clearBgImage()
    setUrlDraft('')
    setUrlError(null)
    toast.success('已移除自定义背景图片')
  }

  return (
    <div className="space-y-4 rounded-xl border border-border/70 bg-card/40 p-4">
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        className="sr-only"
        aria-label="选择本地背景图片文件"
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void handleUploadFile(file)
        }}
      />

      {activeImage ? (
        <div className="relative aspect-[16/7] w-full overflow-hidden rounded-xl border border-border/70 bg-muted">
          {!imageLoadError ? (
            <>
              <img
                src={activeImage}
                alt="当前自定义背景预览"
                className="h-full w-full object-cover"
                style={{ filter: `blur(${Math.min(blur, 12)}px)` }}
                onError={() => setImageLoadError(true)}
              />
              <div className="pointer-events-none absolute inset-0 bg-black" style={{ opacity: overlay / 100 }} />
              <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/60 to-transparent px-3 pt-8 pb-2 text-white">
                <span className="text-[11px] font-medium">播放页效果预览</span>
                <span className="text-[10px] text-white/70">
                  {bgImageSource === 'upload' ? '本地图片' : '图片链接'}
                </span>
              </div>
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 px-4 text-center text-muted-foreground">
              <ImageOff className="h-6 w-6" />
              <p className="text-xs">图片加载失败，请检查链接是否可访问，或重新上传</p>
            </div>
          )}
          <div className="absolute top-2 right-2 flex items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 gap-1 bg-black/50 text-white backdrop-blur-md hover:bg-black/65 hover:text-white"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
            >
              {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
              更换
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              className="h-7 w-7 bg-black/50 text-white backdrop-blur-md hover:bg-black/65 hover:text-white"
              onClick={() => void handleRemove()}
              aria-label="移除自定义背景图片"
              disabled={uploading}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          className="group flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-background/40 px-4 py-7 text-center transition-colors hover:border-primary/60 hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60"
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary transition-transform group-hover:scale-105">
            {uploading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Upload className="h-5 w-5" />}
          </span>
          <span className="text-sm font-medium text-foreground">{uploading ? '正在读取图片…' : '上传背景图片'}</span>
          <span className="text-[11px] text-muted-foreground">
            点击选择本地图片 · 支持 PNG / JPG / WebP / GIF / AVIF / BMP · 最大 15 MB
          </span>
        </button>
      )}

      <div>
        <label htmlFor="appearance-bg-url" className="mb-1.5 block text-xs font-medium text-muted-foreground">
          或粘贴图片链接
        </label>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void handleApplyUrl()
          }}
          className="flex gap-2"
        >
          <Input
            id="appearance-bg-url"
            value={urlDraft}
            onChange={(e) => {
              setUrlDraft(e.target.value)
              if (urlError) setUrlError(null)
            }}
            placeholder="https://example.com/background.jpg"
            aria-invalid={Boolean(urlError)}
            className="min-w-0 flex-1 text-xs"
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" variant="secondary" className="shrink-0" disabled={!urlDraft.trim() || uploading}>
            应用链接
          </Button>
        </form>
        {urlError && (
          <p role="alert" className="mt-1.5 text-[11px] text-destructive">
            {urlError}
          </p>
        )}
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
          图片链接需为可公开访问的 http/https 地址；上传的图片只保存在本机浏览器，不会上传到服务器。
        </p>
      </div>

      {activeImage && !imageLoadError && (
        <div className="border-t border-border/60 pt-1">
          <SettingRow
            label="背景模糊"
            description="柔化图片细节，0px 为原始清晰度"
            onReset={blur !== blurDefault ? resetBlur : undefined}
          >
            <div className="flex w-40 items-center gap-3">
              <Slider
                value={[blur]}
                min={BACKGROUND_BLUR_RANGE.min}
                max={BACKGROUND_BLUR_RANGE.max}
                step={1}
                onValueChange={([v]) => setBlur(v)}
                aria-label="背景模糊程度"
              />
              <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{blur}px</span>
            </div>
          </SettingRow>

          <SettingRow
            label="暗化遮罩"
            description="压暗背景以突出歌词与播放控件"
            onReset={overlay !== overlayDefault ? resetOverlay : undefined}
          >
            <div className="flex w-40 items-center gap-3">
              <Slider
                value={[overlay]}
                min={BACKGROUND_OVERLAY_RANGE.min}
                max={BACKGROUND_OVERLAY_RANGE.max}
                step={5}
                onValueChange={([v]) => setOverlay(v)}
                aria-label="背景暗化遮罩浓度"
              />
              <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{overlay}%</span>
            </div>
          </SettingRow>
        </div>
      )}
    </div>
  )
}

export function BackgroundSettings() {
  const mode = useSettingsStore((s) => s.backgroundMode)
  const setMode = useSettingsStore((s) => s.setBackgroundMode)

  return (
    <section aria-labelledby="appearance-background-heading">
      <div className="mb-3">
        <h4 id="appearance-background-heading" className="text-sm font-semibold">
          背景
        </h4>
        <p className="mt-0.5 text-xs text-muted-foreground">
          选择播放页与首页的氛围背景，首页会自动叠加主题底色保证可读
        </p>
      </div>

      <div role="radiogroup" aria-label="背景模式" className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {MODE_OPTIONS.map((option) => {
          const active = option.value === mode
          const Icon = option.icon
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setMode(option.value)}
              className={cn(
                'flex items-start gap-2.5 rounded-xl border p-3 text-left transition-all duration-200 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none',
                active
                  ? 'border-primary bg-primary/10 shadow-sm'
                  : 'border-border/80 bg-card/50 hover:border-primary/40 hover:bg-card',
              )}
            >
              <span
                className={cn(
                  'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                  active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
                )}
              >
                <Icon className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">{option.label}</span>
                <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </button>
          )
        })}
      </div>

      <div className="mt-4">
        {mode === 'album' && <AlbumBackgroundSettings />}
        {mode === 'gradient' && <GradientSettings />}
        {mode === 'image' && <ImageSettings />}
        {mode === 'solid' && <SolidColorSettings />}
      </div>
    </section>
  )
}
