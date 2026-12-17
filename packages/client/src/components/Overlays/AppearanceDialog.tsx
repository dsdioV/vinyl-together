import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { AppearanceSection } from './Settings/AppearanceSection'

interface AppearanceDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 首页大厅的主题与背景设置弹窗；房间内复用设置面板的「外观」页 */
export function AppearanceDialog({ open, onOpenChange }: AppearanceDialogProps) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <ResponsiveDialogDescription className="sr-only">
          自定义 Vinyl Together 的配色主题、播放器背景与页面背景
        </ResponsiveDialogDescription>
        {/* 竖屏（移动端）使用 Drawer：固定内部高度，ScrollArea 才能拿到可滚动的高度约束 */}
        <div className="flex max-h-[82vh] min-h-0 flex-col portrait:h-[82vh]">
          <div className="shrink-0 border-b border-border/60 px-5 py-4 sm:px-6">
            <ResponsiveDialogTitle className="text-lg font-semibold">主题与背景</ResponsiveDialogTitle>
            <p className="mt-1 text-xs text-muted-foreground">个性化你的听歌空间 · 设置仅保存在当前浏览器并立即生效</p>
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <div className="p-5 sm:p-6">
              <AppearanceSection showHeader={false} />
            </div>
          </ScrollArea>
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
