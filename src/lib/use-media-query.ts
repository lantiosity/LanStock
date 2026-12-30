import { useEffect, useState } from 'react';

/**
 * 订阅 CSS 媒体查询。用于在列表页只挂载当前视口实际显示的视图，
 * 避免桌面表格与移动卡片同时渲染造成移动 WebView 的额外布局与绘制开销。
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return matches;
}
