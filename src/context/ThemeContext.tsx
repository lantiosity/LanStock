import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import {
  DEFAULT_THEME_PREFERENCE,
  THEME_STORAGE_KEY,
  applyThemePreference,
  detectSystemDarkMode,
  normalizeThemePreference,
  readThemePreference,
  resolveThemeMode,
  watchSystemDarkMode,
  writeThemePreference,
  type ResolvedThemeMode,
  type ThemeMode,
  type ThemePaletteId,
  type ThemePreference
} from '@/lib/theme';

type ThemeContextValue = {
  preference: ThemePreference;
  resolvedMode: ResolvedThemeMode;
  systemPrefersDark: boolean;
  setPalette: (palette: ThemePaletteId) => void;
  setMode: (mode: ThemeMode) => void;
  setPreference: (patch: Partial<ThemePreference>) => void;
  resetPreference: () => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readThemePreference());
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => detectSystemDarkMode());
  const resolvedMode = resolveThemeMode(preference.mode, systemPrefersDark);

  // 在浏览器绘制前写入数据属性，避免首帧闪白；内联脚本已在 index.html 提前设置过同样的属性。
  useLayoutEffect(() => {
    applyThemePreference(preference, { resolvedMode });
  }, [preference, resolvedMode]);

  useEffect(() => {
    writeThemePreference(preference);
  }, [preference]);

  useEffect(() => watchSystemDarkMode(setSystemPrefersDark), []);

  // Android 原生系统栏（状态栏 / 手势导航区）跟随当前生效模式切换深浅图标，
  // 与网页端一致，确保深色模式下系统栏图标保持浅色可读。
  useEffect(() => {
    if (import.meta.env.VITE_TARGET !== 'android') return;
    void import('@capacitor/core')
      .then(({ SystemBars, SystemBarsStyle }) =>
        SystemBars.setStyle({
          style: resolvedMode === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light
        })
      )
      .catch(() => undefined);
  }, [resolvedMode]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) setPreferenceState(readThemePreference());
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const setPreference = useCallback((patch: Partial<ThemePreference>) => {
    setPreferenceState((previous) => normalizeThemePreference({ ...previous, ...patch }));
  }, []);

  const setPalette = useCallback(
    (palette: ThemePaletteId) => {
      setPreferenceState((previous) => normalizeThemePreference({ ...previous, palette }));
    },
    []
  );

  const setMode = useCallback((mode: ThemeMode) => {
    setPreferenceState((previous) => normalizeThemePreference({ ...previous, mode }));
  }, []);

  const resetPreference = useCallback(() => {
    setPreferenceState({ ...DEFAULT_THEME_PREFERENCE });
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      preference,
      resolvedMode,
      systemPrefersDark,
      setPalette,
      setMode,
      setPreference,
      resetPreference
    }),
    [preference, resolvedMode, systemPrefersDark, setPalette, setMode, setPreference, resetPreference]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return context;
}
