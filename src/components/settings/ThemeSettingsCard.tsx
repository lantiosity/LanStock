import { Check, Monitor, Moon, Palette, RotateCcw, Sun } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useTheme } from '@/context/ThemeContext';
import {
  DEFAULT_THEME_PREFERENCE,
  THEME_MODES,
  THEME_PALETTES,
  getThemeModeOption,
  getThemePalette,
  type ThemeMode
} from '@/lib/theme';
import { Button } from '@/components/ui/Button';

const MODE_ICONS: Record<ThemeMode, typeof Sun> = {
  light: Sun,
  dark: Moon,
  system: Monitor
};

export function ThemeSettingsCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { preference, resolvedMode, systemPrefersDark, setPalette, setMode, resetPreference } = useTheme();
  const activePalette = getThemePalette(preference.palette);
  const activeMode = getThemeModeOption(preference.mode);
  const isDefault =
    preference.palette === DEFAULT_THEME_PREFERENCE.palette && preference.mode === DEFAULT_THEME_PREFERENCE.mode;

  return (
    <section
      className="card settings-card appearance-card"
      aria-labelledby={embedded ? undefined : 'appearance-title'}
      aria-label={embedded ? '外观与主题选项' : undefined}
    >
      {!embedded && (
        <div className="data-card-head">
          <div>
            <span className="eyebrow">APPEARANCE</span>
            <h2 id="appearance-title">外观与主题</h2>
            <p>选择喜欢的配色与显示模式。修改会立即生效并保存在当前设备，不会同步到其他设备，也不会影响库存数据。</p>
          </div>
          <span className="settings-card-icon appearance-card-icon"><Palette size={21} /></span>
        </div>
      )}

      <div className="appearance-section">
        <div className="appearance-section-head">
          <div>
            <strong>配色风格</strong>
            <span>当前：{activePalette.name} · {activePalette.description}</span>
          </div>
          {!isDefault && (
            <Button type="button" variant="ghost" size="sm" icon={<RotateCcw size={14} />} onClick={resetPreference}>
              恢复默认
            </Button>
          )}
        </div>
        <div className="theme-palette-grid" role="radiogroup" aria-label="配色风格">
          {THEME_PALETTES.map((palette) => {
            const swatch = palette.preview[resolvedMode];
            const selected = preference.palette === palette.id;
            return (
              <button
                key={palette.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={`${palette.name}：${palette.description}`}
                className={cn('theme-palette-card', selected && 'is-active')}
                onClick={() => setPalette(palette.id)}
                data-theme-option={palette.id}
              >
                <span className="theme-palette-preview" aria-hidden="true" style={{ background: swatch.bg }}>
                  <span className="theme-palette-side" style={{ background: swatch.sidebar }}>
                    <span className="theme-palette-side-dot" style={{ background: swatch.accent }} />
                    <span className="theme-palette-side-line" />
                    <span className="theme-palette-side-line short" />
                    <span className="theme-palette-side-line" />
                    <span className="theme-palette-side-line short" />
                  </span>
                  <span className="theme-palette-body">
                    <span className="theme-palette-topline" style={{ background: swatch.line }} />
                    <span className="theme-palette-cardbox" style={{ background: swatch.surface, borderColor: swatch.line }}>
                      <span className="theme-palette-brand" style={{ background: swatch.brand }} />
                      <span className="theme-palette-text" style={{ background: swatch.ink }} />
                      <span className="theme-palette-text short" style={{ background: swatch.line }} />
                      <span className="theme-palette-accent" style={{ background: swatch.accent }} />
                    </span>
                  </span>
                </span>
                <span className="theme-palette-info">
                  <strong>{palette.name}</strong>
                  <small>{palette.description}</small>
                </span>
                <span className="theme-palette-radio" aria-hidden="true">
                  {selected && <Check size={11} strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="appearance-section">
        <div className="appearance-section-head">
          <div>
            <strong>显示模式</strong>
            <span>
              {preference.mode === 'system'
                ? `跟随系统：当前系统为${systemPrefersDark ? '深色' : '浅色'}外观，系统切换时应用会自动跟随`
                : activeMode.description}
            </span>
          </div>
        </div>
        <div className="theme-mode-group" role="radiogroup" aria-label="显示模式">
          {THEME_MODES.map((mode) => {
            const Icon = MODE_ICONS[mode.id];
            const selected = preference.mode === mode.id;
            return (
              <button
                key={mode.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={cn('theme-mode-card', selected && 'is-active')}
                onClick={() => setMode(mode.id)}
                data-mode-option={mode.id}
              >
                <span className="theme-mode-icon" aria-hidden="true"><Icon size={18} /></span>
                <span className="theme-mode-text">
                  <strong>{mode.name}</strong>
                  <small>
                    {mode.id === 'system'
                      ? systemPrefersDark
                        ? '当前系统：深色'
                        : '当前系统：浅色'
                      : mode.id === 'dark'
                        ? '低光环境更舒适'
                        : '适合白天与强光环境'}
                  </small>
                </span>
                <span className="theme-mode-radio" aria-hidden="true">
                  {selected && <Check size={11} strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="appearance-status" aria-live="polite" data-resolved-mode={resolvedMode} data-resolved-palette={preference.palette}>
        <span className="appearance-status-dot" style={{ background: activePalette.preview[resolvedMode].accent }} />
        <span>
          当前生效：<strong>{activePalette.name} · {resolvedMode === 'dark' ? '深色模式' : '浅色模式'}</strong>
        </span>
        <span className="appearance-status-note">偏好仅保存在当前设备</span>
      </div>
    </section>
  );
}
