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

const target = import.meta.env.VITE_TARGET ?? 'web';
const isNativeShell = target === 'android' || target === 'electron';
// 独立桌面（自定义协议）与 Android WebView 使用 Hash 路由，避免本地资源服务器的深层路径回落差异；
// Web / PWA 保持 BrowserRouter，不改变现有地址与 PWA 行为。
const Router = isNativeShell ? HashRouter : BrowserRouter;

async function bootstrap(): Promise<void> {
  if (target === 'android') {
    // 仅在 Android 构建中加载并安装原生 API 桥；Web/桌面版本不会下载这段代码。
    const { installAndroidBridge } = await import('./lib/native/android-bridge');
    installAndroidBridge();
    // Android 硬件返回键：优先回退 WebView 历史，已在根页面时退出应用。
    const { App } = await import('@capacitor/app');
    void App.addListener('backButton', ({ canGoBack }) => {
      if (canGoBack && window.history.length > 1) window.history.back();
      else void App.exitApp();
    });
  }
  if (!isNativeShell) registerSW({ immediate: true });

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Router>
        <ToastProvider>
          <ConfirmProvider>
            <AppProvider>
              <ServerStorageProvider>
                <SyncProvider>
                  <App />
                </SyncProvider>
              </ServerStorageProvider>
            </AppProvider>
          </ConfirmProvider>
        </ToastProvider>
      </Router>
    </StrictMode>
  );
}

void bootstrap();
