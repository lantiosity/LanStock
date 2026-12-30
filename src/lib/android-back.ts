/**
 * Android 硬件返回键的层级导航规则。
 *
 * - 有打开的对话框 / 抽屉 / 菜单时先关闭最上层覆盖层；
 * - 子页面返回所属业务父页（入库子页 → 入库工作台，出库子页 → 出库工作台）；
 * - 顶层页面返回首页；首页再按返回则交给 Android 退出应用。
 * 不读取浏览器历史，因此“返回”始终按页面层级而不是访问顺序移动。
 */
export const ANDROID_BACK_EVENT = 'lanstock:android-back';
export const ANDROID_BACK_EXIT_EVENT = 'lanstock:android-back-exit';

const OPEN_LAYER_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[data-radix-popper-content-wrapper] [data-state="open"]'
].join(',');

/** 计算硬件返回应到达的父级路径；已在首页时返回 null（退出应用）。 */
export function getAndroidBackTarget(pathname: string): string | null {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/') return null;
  if (normalized === '/inbound' || normalized === '/outbound') return '/';
  if (normalized.startsWith('/inbound/')) return '/inbound';
  if (normalized.startsWith('/outbound/')) return '/outbound';
  if (normalized.startsWith('/settings/')) return '/settings';
  return '/';
}

/** 返回是否检测到打开的可关闭覆盖层，并用 Escape 关闭最上层。 */
export function dismissTopLayerOnBack(doc: Document = document): boolean {
  if (!doc.querySelector(OPEN_LAYER_SELECTOR)) return false;
  doc.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true
    })
  );
  return true;
}
