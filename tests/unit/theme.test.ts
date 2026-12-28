import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_THEME_PREFERENCE,
  THEME_MODES,
  THEME_PALETTES,
  THEME_STORAGE_KEY,
  applyThemePreference,
  getThemePalette,
  normalizeThemePreference,
  readThemePreference,
  resolveThemeMode,
  writeThemePreference
} from '@/lib/theme';

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, value);
    })
  };
}

describe('主题偏好模型', () => {
  it('提供四套配色、三种显示模式与合法的默认偏好', () => {
    expect(THEME_PALETTES.map((p) => p.id)).toEqual(['forest', 'ocean', 'violet', 'terracotta']);
    expect(new Set(THEME_PALETTES.map((p) => p.id)).size).toBe(4);
    expect(THEME_MODES.map((m) => m.id)).toEqual(['light', 'dark', 'system']);
    expect(DEFAULT_THEME_PREFERENCE).toEqual({ palette: 'forest', mode: 'light' });
    for (const palette of THEME_PALETTES) {
      expect(palette.name).toBeTruthy();
      expect(palette.description).toBeTruthy();
      for (const mode of ['light', 'dark'] as const) {
        expect(palette.metaColor[mode]).toMatch(/^#[0-9a-f]{6}$/i);
        expect(palette.preview[mode].bg).toMatch(/^#[0-9a-f]{6}$/i);
        expect(palette.preview[mode].surface).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
    expect(getThemePalette('ocean').name).toBe('海湾蓝');
  });

  it('校验非法或缺失的偏好，并在部分字段合法时保留合法部分', () => {
    expect(normalizeThemePreference(null)).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(normalizeThemePreference({ palette: 'unknown', mode: 'neon' })).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(normalizeThemePreference({ palette: 'violet', mode: 'system' })).toEqual({ palette: 'violet', mode: 'system' });
    expect(normalizeThemePreference({ palette: 'terracotta', mode: 'bad' })).toEqual({ palette: 'terracotta', mode: 'light' });
    expect(normalizeThemePreference({ palette: 'bad', mode: 'dark' })).toEqual({ palette: 'forest', mode: 'dark' });
  });

  it('从本地存储读取、写入并容忍损坏数据或存储不可用', () => {
    const storage = fakeStorage();
    expect(readThemePreference(storage)).toEqual(DEFAULT_THEME_PREFERENCE);
    writeThemePreference({ palette: 'ocean', mode: 'dark' }, storage);
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe(JSON.stringify({ palette: 'ocean', mode: 'dark' }));
    expect(readThemePreference(storage)).toEqual({ palette: 'ocean', mode: 'dark' });

    const corrupted = fakeStorage({ [THEME_STORAGE_KEY]: '{bad json' });
    expect(readThemePreference(corrupted)).toEqual(DEFAULT_THEME_PREFERENCE);

    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      }
    };
    expect(readThemePreference(throwing)).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(() => writeThemePreference({ palette: 'violet', mode: 'dark' }, throwing)).not.toThrow();
  });

  it('解析浅色、深色与跟随系统模式', () => {
    expect(resolveThemeMode('light', true)).toBe('light');
    expect(resolveThemeMode('dark', false)).toBe('dark');
    expect(resolveThemeMode('system', false)).toBe('light');
    expect(resolveThemeMode('system', true)).toBe('dark');
  });

  it('应用到 html 数据属性、color-scheme 与浏览器主题色', () => {
    const meta = { attrs: {} as Record<string, string>, setAttribute(name: string, value: string) { this.attrs[name] = value; } };
    const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
    const doc = { documentElement: root, querySelector: () => meta };
    const resolved = applyThemePreference(
      { palette: 'violet', mode: 'system' },
      { systemPrefersDark: true, doc: doc as unknown as Document }
    );
    expect(resolved).toBe('dark');
    expect(root.dataset).toMatchObject({ theme: 'violet', mode: 'dark', themeMode: 'system' });
    expect(root.style.colorScheme).toBe('dark');
    expect(meta.attrs.content).toBe(getThemePalette('violet').metaColor.dark);

    const resolvedLight = applyThemePreference(
      { palette: 'terracotta', mode: 'light' },
      { systemPrefersDark: true, doc: doc as unknown as Document }
    );
    expect(resolvedLight).toBe('light');
    expect(root.dataset).toMatchObject({ theme: 'terracotta', mode: 'light', themeMode: 'light' });
    expect(meta.attrs.content).toBe(getThemePalette('terracotta').metaColor.light);
  });
});
