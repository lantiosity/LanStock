import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';

export default defineConfig(({ mode }) => {
  // 仅 Web/PWA 目标启用 VitePWA；Electron / Android 外壳不注册 Service Worker，
  // 避免产物中混入 sw.js、workbox-*.js 与 manifest.webmanifest。
  const isWebTarget = mode !== 'electron' && mode !== 'android';
  // 开发模式下 /api 代理沿用与服务端相同的 .env（PORT），未配置时回落到 8787。
  const fileEnv = loadEnv(mode, process.cwd(), '');
  const apiPort = Number(process.env.PORT || fileEnv.PORT) || 8787;
  const rawHost = (process.env.HOST || fileEnv.HOST || '127.0.0.1').trim();
  const apiHost = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
  const targetHost = apiHost.includes(':') && !apiHost.startsWith('[') ? `[${apiHost}]` : apiHost;

  return {
  plugins: [
    react(),
    ...(isWebTarget
      ? [
          VitePWA({
            registerType: 'autoUpdate',
            injectRegister: null,
            includeAssets: ['favicon.svg', 'apple-touch-icon.png', 'icons/*.png'],
            manifest: {
              name: 'LanStock',
              short_name: 'LanStock',
              description: '本地优先、多端同步的电子元器件库存管理软件',
              lang: 'zh-CN',
              theme_color: '#153e35',
              background_color: '#f4f1ea',
              display: 'standalone',
              orientation: 'any',
              start_url: '/',
              scope: '/',
              categories: ['productivity', 'utilities', 'business'],
              icons: [
                { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
                { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
                { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
              ]
            },
            workbox: {
              globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
              globIgnores: ['**/noto-sans-sc-*.woff2'],
              navigateFallback: '/index.html',
              navigateFallbackDenylist: [/^\/api\//],
              cleanupOutdatedCaches: true,
              clientsClaim: true,
              skipWaiting: true,
              maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
              runtimeCaching: [
                {
                  urlPattern: /\/assets\/noto-sans-sc-.*\.woff2$/,
                  handler: 'CacheFirst',
                  options: {
                    cacheName: 'lanstock-cjk-fonts',
                    expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 365 },
                    cacheableResponse: { statuses: [200] }
                  }
                }
              ]
            },
            devOptions: { enabled: false }
          })
        ]
      : [])
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@shared': path.resolve(__dirname, 'shared'),
      // src/main.tsx 无条件导入 virtual:pwa-register；非 Web 目标用空实现替换该虚拟模块，
      // 构建既不依赖 PWA 插件，也不会把 Service Worker 注册逻辑打进外壳产物。
      ...(isWebTarget ? {} : { 'virtual:pwa-register': path.resolve(__dirname, 'src/lib/pwa-register-stub.ts') })
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: `http://${targetHost}:${apiPort}`, changeOrigin: false }
    }
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1800
  }
  };
});
