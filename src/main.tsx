import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, HashRouter } from 'react-router-dom';
import { registerSW } from 'virtual:pwa-register';
import '@fontsource-variable/manrope';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/noto-sans-sc';
import '@/styles/index.css';
import App from './App';
import { ToastProvider } from '@/context/ToastContext';
import { ConfirmProvider } from '@/context/ConfirmContext';
import { AppProvider } from '@/context/AppContext';
import { ServerStorageProvider } from '@/context/ServerStorageContext';
import { SyncProvider } from '@/context/SyncContext';
import { ThemeProvider } from '@/context/ThemeContext';
import { AndroidBackHandler } from '@/components/layout/AndroidBackHandler';
import { ImageSyncHost } from '@/components/ImageSyncHost';
import { LcscInfoSyncHost } from '@/components/LcscInfoSyncHost';
import { UpdateHost } from '@/components/UpdateHost';
import { ANDROID_BACK_EVENT } from '@/lib/android-back';
import { applyThemePreference, readThemePreference } from '@/lib/theme';

const target = import.meta.env.VITE_TARGET ?? 'web';
const isNativeShell = target === 'android' || target === 'electron';
document.documentElement.dataset.target = target;
// 独立桌面（自定义协议）与 Android WebView 使用 Hash 路由，避免本地资源服务器的深层路径回落差异；
// Web / PWA 保持 BrowserRouter，不改变现有地址与 PWA 行为。
const Router = isNativeShell ? HashRouter : BrowserRouter;

// 在 React 首次渲染前同步恢复外观偏好，避免浅色主题闪烁（不依赖被 CSP 拦截的内联脚本）。
applyThemePreference(readThemePreference());

async function bootstrap(): Promise<void> {
  if (target === 'android') {
    // 仅在 Android 构建中加载并安装原生 API 桥；Web/桌面版本不会下载这段代码。
    const { installAndroidBridge } = await import('./lib/native/android-bridge');
    installAndroidBridge();
    // Android 硬件返回键：交给路由层的层级返回处理器处理。
    const { App } = await import('@capacitor/app');
    void App.addListener('backButton', () => {
      // 路由与覆盖层的返回规则统一由 AndroidBackHandler 处理。
      window.dispatchEvent(new Event(ANDROID_BACK_EVENT));
    });
  }
  if (!isNativeShell) registerSW({ immediate: true });

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ThemeProvider>
        <Router>
          <AndroidBackHandler />
          <ToastProvider>
            <ConfirmProvider>
              <AppProvider>
                <ServerStorageProvider>
                  <SyncProvider>
                    <ImageSyncHost />
                    <LcscInfoSyncHost />
                    <UpdateHost />
                    <App />
                  </SyncProvider>
                </ServerStorageProvider>
              </AppProvider>
            </ConfirmProvider>
          </ToastProvider>
        </Router>
      </ThemeProvider>
    </StrictMode>
  );
}

void bootstrap();
