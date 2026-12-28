/**
 * 外观主题：配色风格 × 浅色 / 深色 / 跟随系统。
 *
 * 偏好保存在 localStorage，仅作用于当前设备，不参与团队同步与完整备份。
 * 主题变量定义见 src/styles/themes.css；html[data-theme][data-mode] 控制生效样式。
 */

export type ThemePaletteId = 'forest' | 'ocean' | 'violet' | 'terracotta';
export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedThemeMode = 'light' | 'dark';

export type ThemePreference = {
  palette: ThemePaletteId;
  mode: ThemeMode;
};

export type ThemeSwatch = {
  bg: string;
  surface: string;
  brand: string;
  accent: string;
  sidebar: string;
  ink: string;
  line: string;
};

export type ThemePalette = {
  id: ThemePaletteId;
  name: string;
  description: string;
  preview: { light: ThemeSwatch; dark: ThemeSwatch };
  metaColor: { light: string; dark: string };
};

export type ThemeModeOption = {
  id: ThemeMode;
  name: string;
  description: string;
};

export const THEME_STORAGE_KEY = 'lanstock.theme.v1';

export const DEFAULT_THEME_PREFERENCE: ThemePreference = {
  palette: 'forest',
  mode: 'light'
};

export const THEME_PALETTES: readonly ThemePalette[] = [
  {
    id: 'forest',
    name: '森林绿',
    description: '温润绿与琥珀，沉静耐看',
    preview: {
      light: {
        bg: '#f2efe7',
        surface: '#ffffff',
        brand: '#184b3f',
        accent: '#e7a23c',
        sidebar: '#143f35',
        ink: '#33433e',
        line: '#e6e0d4'
      },
      dark: {
        bg: '#0e1413',
        surface: '#161f1d',
        brand: '#2b7361',
        accent: '#e7a23c',
        sidebar: '#0a241e',
        ink: '#c2d0cb',
        line: '#2b3a36'
      }
    },
    metaColor: { light: '#153e35', dark: '#0e1413' }
  },
  {
    id: 'ocean',
    name: '海湾蓝',
    description: '清透海蓝与暖金，理性明亮',
    preview: {
      light: {
        bg: '#edf2f5',
        surface: '#ffffff',
        brand: '#1b4f6e',
        accent: '#e3a13e',
        sidebar: '#123f57',
        ink: '#2c3d46',
        line: '#d6e0e7'
      },
      dark: {
        bg: '#0c141a',
        surface: '#132029',
        brand: '#2a6c90',
        accent: '#e3a13e',
        sidebar: '#0a2739',
        ink: '#bfd0db',
        line: '#263b49'
      }
    },
    metaColor: { light: '#12374f', dark: '#0c141a' }
  },
  {
    id: 'violet',
    name: '紫罗兰',
    description: '柔雾紫与暖金，优雅克制',
    preview: {
      light: {
        bg: '#f3eff7',
        surface: '#ffffff',
        brand: '#57407f',
        accent: '#dfa33f',
        sidebar: '#35234f',
        ink: '#3b3249',
        line: '#e2d8e9'
      },
      dark: {
        bg: '#110d16',
        surface: '#1a1421',
        brand: '#7559a3',
        accent: '#dfa33f',
        sidebar: '#211531',
        ink: '#cdc2db',
        line: '#352b41'
      }
    },
    metaColor: { light: '#3c2b5c', dark: '#110d16' }
  },
  {
    id: 'terracotta',
    name: '赤陶橙',
    description: '暖陶棕与麦金，质朴温暖',
    preview: {
      light: {
        bg: '#f5efe8',
        surface: '#ffffff',
        brand: '#8a4a2e',
        accent: '#d99a3b',
        sidebar: '#472719',
        ink: '#43342a',
        line: '#e8ddd1'
      },
      dark: {
        bg: '#15100d',
        surface: '#211914',
        brand: '#a9613f',
        accent: '#d99a3b',
        sidebar: '#2a160d',
        ink: '#d6c6b9',
        line: '#3e3026'
      }
    },
    metaColor: { light: '#5f301c', dark: '#15100d' }
  }
];

export const THEME_MODES: readonly ThemeModeOption[] = [
  { id: 'light', name: '浅色', description: '明亮清晰，适合白天与强光环境' },
  { id: 'dark', name: '深色', description: '降低亮度与眩光，适合夜间和低光环境' },
  { id: 'system', name: '跟随系统', description: '自动匹配设备当前的浅色 / 深色外观' }
];

const PALETTE_IDS = new Set<string>(THEME_PALETTES.map((palette) => palette.id));
const MODE_IDS = new Set<string>(THEME_MODES.map((mode) => mode.id));

export function getThemePalette(id: ThemePaletteId): ThemePalette {
  return THEME_PALETTES.find((palette) => palette.id === id) ?? THEME_PALETTES[0];
}

export function getThemeModeOption(id: ThemeMode): ThemeModeOption {
  return THEME_MODES.find((mode) => mode.id === id) ?? THEME_MODES[0];
}

/** 校验并补齐任意输入为合法主题偏好（用于读取本地存储与设置更新）。 */
export function normalizeThemePreference(value: unknown): ThemePreference {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const palette =
    typeof record.palette === 'string' && PALETTE_IDS.has(record.palette)
      ? (record.palette as ThemePaletteId)
      : DEFAULT_THEME_PREFERENCE.palette;
  const mode =
    typeof record.mode === 'string' && MODE_IDS.has(record.mode)
      ? (record.mode as ThemeMode)
      : DEFAULT_THEME_PREFERENCE.mode;
  return { palette, mode };
}

export function resolveThemeMode(mode: ThemeMode, systemPrefersDark: boolean): ResolvedThemeMode {
  if (mode === 'system') return systemPrefersDark ? 'dark' : 'light';
  return mode;
}

type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function readThemePreference(storage?: ThemeStorage | null): ThemePreference {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!target) return { ...DEFAULT_THEME_PREFERENCE };
    const raw = target.getItem(THEME_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THEME_PREFERENCE };
    return normalizeThemePreference(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THEME_PREFERENCE };
  }
}

export function writeThemePreference(preference: ThemePreference, storage?: ThemeStorage | null): void {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!target) return;
    target.setItem(THEME_STORAGE_KEY, JSON.stringify(normalizeThemePreference(preference)));
  } catch {
    // 隐私模式或禁用 localStorage 时仍允许本次会话切换主题。
  }
}

export function detectSystemDarkMode(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

/** 订阅系统深浅外观变化，返回取消订阅函数。 */
export function watchSystemDarkMode(onChange: (prefersDark: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const handleChange = (event: MediaQueryListEvent) => onChange(event.matches);
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', handleChange);
    return () => media.removeEventListener('change', handleChange);
  }
  media.addListener(handleChange);
  return () => media.removeListener(handleChange);
}

type ThemeDocument = Pick<Document, 'documentElement'> & {
  querySelector(selectors: string): Element | null;
};

/** 将主题写到 html[data-theme][data-mode] 并同步浏览器界面主题色。 */
export function applyThemePreference(
  preference: ThemePreference,
  options: {
    resolvedMode?: ResolvedThemeMode;
    systemPrefersDark?: boolean;
    doc?: ThemeDocument | null;
  } = {}
): ResolvedThemeMode {
  const normalized = normalizeThemePreference(preference);
  const resolvedMode =
    options.resolvedMode ??
    resolveThemeMode(normalized.mode, options.systemPrefersDark ?? detectSystemDarkMode());
  const doc = options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null;
  if (doc) {
    const root = doc.documentElement;
    root.dataset.theme = normalized.palette;
    root.dataset.mode = resolvedMode;
    root.dataset.themeMode = normalized.mode;
    root.style.colorScheme = resolvedMode;
    const meta = doc.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', getThemePalette(normalized.palette).metaColor[resolvedMode]);
    }
  }
  return resolvedMode;
}
