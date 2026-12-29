/**
 * 非 Web 目标（Electron / Android）下 `virtual:pwa-register` 的构建期空实现。
 *
 * `src/main.tsx` 会无条件导入 `virtual:pwa-register`，但只有 Web/PWA 构建启用了 VitePWA 插件。
 * `vite.config.ts` 在非 Web 模式下把该虚拟模块别名到此文件，使外壳构建既不注册 Service Worker，
 * 也不会将 workbox 运行时打进安装包。
 */
export interface RegisterSWOptions {
  immediate?: boolean;
  onNeedRefresh?: () => void;
  onOfflineReady?: () => void;
  onRegistered?: (registration: ServiceWorkerRegistration | undefined) => void;
  onRegisteredSW?: (swUrl: string, registration: ServiceWorkerRegistration | undefined) => void;
  onRegisterError?: (error: unknown) => void;
}

/** 空实现：非 Web 目标不存在 Service Worker，调用时什么也不做。 */
export function registerSW(_options?: RegisterSWOptions): (reloadPage?: boolean) => Promise<void> {
  return async (_reloadPage?: boolean): Promise<void> => {};
}
