import { useState } from 'react'
import { Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useSettingsStore } from '@/stores/settingsStore'
import { BackgroundSettings } from './BackgroundSettings'
import { ThemeSelector } from './ThemeSelector'

interface AppearanceSectionProps {
  /** 弹窗自身已有标题栏时可关闭这里的介绍头，避免标题重复 */
  showHeader?: boolean
}

export function AppearanceSection({ showHeader = true }: AppearanceSectionProps = {}) {
  const resetAppearance = useSettingsStore((s) => s.resetAppearance)
  const [resetting, setResetting] = useState(false)

  const handleReset = async () => {
    if (resetting) return
    setResetting(true)
    try {
      await resetAppearance()
      toast.success('外观已恢复默认设置')
    } finally {
      setResetting(false)
    }
  }

  return (
    <div className="space-y-7">
      {showHeader ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-semibold">主题与背景</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              打造属于你的听歌空间 · 修改后立即生效，仅保存在当前浏览器
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleReset()}
            disabled={resetting}
            className="shrink-0"
          >
            {resetting ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
            恢复默认外观
          </Button>
        </div>
      ) : (
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleReset()}
            disabled={resetting}
            className="shrink-0"
          >
            {resetting ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
            恢复默认外观
          </Button>
        </div>
      )}

      <ThemeSelector />

      <BackgroundSettings />

      <p className="text-[11px] leading-relaxed text-muted-foreground/80">
        外观属于个人偏好，不会同步给房间内其他成员；换设备或清除浏览器数据后需要重新设置。
      </p>
    </div>
  )
}
