import { Check } from 'lucide-react'
import { THEMES, getThemeMeta, type ThemeMeta } from '@/lib/appearance'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/settingsStore'

function ThemePreview({ meta, active }: { meta: ThemeMeta; active: boolean }) {
  const p = meta.preview
  return (
    <div className="relative h-[74px] overflow-hidden p-2.5" style={{ backgroundColor: p.background }}>
      <div className="flex items-center gap-1.5">
        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: p.accent }} />
        <span className="h-1 w-10 rounded-full" style={{ backgroundColor: p.foreground, opacity: 0.8 }} />
        <span className="ml-auto h-1 w-4 rounded-full" style={{ backgroundColor: p.foreground, opacity: 0.25 }} />
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <div
          className="flex h-9 flex-1 flex-col justify-center gap-1.5 rounded-md px-2"
          style={{ backgroundColor: p.card }}
        >
          <span className="h-1 w-3/4 rounded-full" style={{ backgroundColor: p.foreground, opacity: 0.85 }} />
          <span className="h-1 w-1/2 rounded-full" style={{ backgroundColor: p.foreground, opacity: 0.35 }} />
        </div>
        <span className="flex h-5 w-10 items-center justify-center rounded-md" style={{ backgroundColor: p.accent }}>
          <span className="h-1 w-5 rounded-full" style={{ backgroundColor: p.accentForeground, opacity: 0.92 }} />
        </span>
      </div>
      {active && (
        <span
          className="absolute right-2 top-2 flex h-4 w-4 items-center justify-center rounded-full shadow-sm"
          style={{ backgroundColor: p.accent, color: p.accentForeground }}
        >
          <Check className="h-2.5 w-2.5" strokeWidth={3.5} />
        </span>
      )}
    </div>
  )
}

export function ThemeSelector() {
  const theme = useSettingsStore((s) => s.theme)
  const setTheme = useSettingsStore((s) => s.setTheme)
  const current = getThemeMeta(theme)

  return (
    <section aria-labelledby="appearance-theme-heading">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 id="appearance-theme-heading" className="text-sm font-semibold">
            配色主题
          </h4>
          <p className="mt-0.5 text-xs text-muted-foreground">同时改变大厅、房间界面与弹窗的配色</p>
        </div>
        <span className="shrink-0 rounded-full border border-border/70 bg-muted/50 px-2.5 py-0.5 text-[11px] text-muted-foreground">
          当前：{current.name} · {current.mode === 'dark' ? '深色' : '浅色'}
        </span>
      </div>

      <div role="group" aria-label="配色主题" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-4">
        {THEMES.map((item) => {
          const active = item.id === theme
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              aria-label={`${item.name}主题（${item.mode === 'dark' ? '深色' : '浅色'}）`}
              title={item.description}
              onClick={() => setTheme(item.id)}
              className={cn(
                'group overflow-hidden rounded-xl border bg-card text-left transition-all duration-200 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none',
                active
                  ? 'border-primary shadow-sm ring-2 ring-primary/30'
                  : 'border-border/80 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-sm',
              )}
            >
              <ThemePreview meta={item} active={active} />
              <div className="flex items-center justify-between gap-1 px-2.5 py-2">
                <span className="truncate text-xs font-medium text-foreground">{item.name}</span>
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  {item.mode === 'dark' ? '深色' : '浅色'}
                </span>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}
