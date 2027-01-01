/**
 * LanStock · Electron 桌面主进程
 *
 * 独立桌面软件架构：
 * - 主进程内嵌现有 Express 应用（静态界面 + 立创/Git 无状态代理），只监听 127.0.0.1 随机端口；
 * - 界面通过自定义安全协议 `lanstock://app/` 加载，而不是直接访问随机端口；
 *   这样 IndexedDB 的来源（origin）在所有启动之间保持稳定，库存数据可以跨重启持久保存；
 * - 协议处理器把所有 `lanstock://app/*` 请求转发到内嵌服务，并附加仅存在于本次进程内存中的
 *   随机访问令牌；本机其它进程即使扫描到内嵌端口也无法调用 API；
 * - 渲染进程禁用 Node 集成、启用 contextIsolation 与沙箱，外部链接交给系统浏览器。
 */
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  protocol,
  session,
  shell,
  type MenuItemConstructorOptions
} from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createApp } from '../server/app';
import { createGitService } from '../server/git';
import { oauthClientIdsFromEnv } from '../server/oauth';
import { getLocalSystemIdentity } from '../server/system-identity';
import { createUpdateController, type UpdateController } from '../server/update';
import { APP_VERSION } from '../shared/version';
import type { GitProviderId } from '../shared/contracts';
import {
  consumeInstallErrorLog,
  createDesktopUpdateAdapter,
  createUnsupportedDesktopUpdateController,
  resolveDesktopUpdatePlatform
} from './update-install';

const APP_SCHEME = 'lanstock';
const APP_HOST = 'app';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const APP_ID = 'cn.lanstock.desktop';
const APP_NAME = 'LanStock';
app.setName('LanStock');
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

interface EmbeddedServer {
  baseUrl: string;
  token: string;
  close(): Promise<void>;
}

let embeddedServer: EmbeddedServer | null = null;
let mainWindow: BrowserWindow | null = null;
let shuttingDown = false;

function isInternalUrl(url: string): boolean {
  return url === APP_ORIGIN || url.startsWith(`${APP_ORIGIN}/`) || url.startsWith(`${APP_ORIGIN}#`);
}

function resolveStaticDir(): string {
  // 打包后的正式桌面版不得被本地环境变量重定向到任意静态资源目录。
  const override = app.isPackaged ? '' : process.env.LANSTOCK_STATIC_DIR?.trim();
  if (override) return path.resolve(override);
  const appPath = app.getAppPath();
  if (app.isPackaged) return path.join(appPath, 'dist');
  const electronDist = path.join(appPath, 'dist-electron');
  return fs.existsSync(path.join(electronDist, 'index.html')) ? electronDist : path.join(appPath, 'dist');
}

function resolveIconPath(): string | undefined {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, 'icon.png'),
    path.join(appPath, 'public', 'icons', 'icon-512.png'),
    path.join(appPath, 'public', 'icons', 'icon-192.png')
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

async function startEmbeddedServer(staticDir: string): Promise<EmbeddedServer> {
  const token = crypto.randomBytes(32).toString('base64url');
  // 仅用于自动化联调的本地 Git 上游覆盖；正常发布时这些环境变量为空，始终访问官方 API。
  const baseUrls: Partial<Record<GitProviderId, string>> = {};
  const envBaseNames: Array<[GitProviderId, string]> = [
    ['github', 'LANSTOCK_GIT_API_BASE_GITHUB'],
    ['gitee', 'LANSTOCK_GIT_API_BASE_GITEE'],
    ['gitlab', 'LANSTOCK_GIT_API_BASE_GITLAB']
  ];
  // 仅开发/未打包运行允许覆盖 Git API 基址；正式版始终访问官方 API。
  if (!app.isPackaged) {
    for (const [provider, envName] of envBaseNames) {
      const override = process.env[envName]?.trim();
      if (override) baseUrls[provider] = override;
    }
  }
  const git = Object.keys(baseUrls).length > 0 ? createGitService(undefined, { baseUrls }) : undefined;
  // 仅 Windows / Linux 支持自动更新；其它平台（如 macOS）明确降级为不支持，不映射为 Linux。
  const updatePlatform = resolveDesktopUpdatePlatform(process.platform);
  const updater: UpdateController = updatePlatform
    ? createUpdateController({
        currentVersion: APP_VERSION,
        platform: updatePlatform,
        arch: process.arch,
        electronVersion: process.versions.electron,
        adapter: createDesktopUpdateAdapter({
          userDataDir: app.getPath('userData'),
          exePath: app.getPath('exe'),
          isPackaged: app.isPackaged,
          platform: process.platform,
          sevenZipPath: path.join(
            process.resourcesPath,
            'updater',
            process.platform === 'win32' ? '7za.exe' : '7za'
          ),
          quit: () => app.quit()
        })
      })
    : createUnsupportedDesktopUpdateController(APP_VERSION);
  const expressApp = createApp({
    staticDir,
    apiToken: token,
    oauthClientIds: oauthClientIdsFromEnv(process.env),
    systemIdentity: getLocalSystemIdentity(),
    // 桌面壳可通过团队服务器模式连接用户指定的远程 LanStock 服务器；仍只允许 HTTP(S) 网络请求。
    cspConnectSrc: "'self' https: http:",
    updater,
    ...(git ? { git } : {})
  });
  const server = http.createServer(expressApp);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

function registerAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    if (!embeddedServer) return new Response('LanStock 本地服务尚未就绪', { status: 503 });
    let incoming: URL;
    try {
      incoming = new URL(request.url);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (incoming.host !== APP_HOST) return new Response('Not found', { status: 404 });

    const target = `${embeddedServer.baseUrl}${incoming.pathname}${incoming.search}`;
    const headers = new Headers();
    for (const name of ['accept', 'accept-language', 'content-type', 'range', 'if-none-match', 'if-modified-since']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set('x-lanstock-client', embeddedServer.token);

    const method = request.method.toUpperCase();
    let body: ArrayBuffer | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await request.arrayBuffer();
      } catch {
        return new Response('无法读取请求内容', { status: 400 });
      }
    }

    try {
      const upstream = await fetch(target, { method, headers, body, redirect: 'manual' });
      const responseHeaders = new Headers();
      upstream.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) responseHeaders.set(key, value);
      });
      // 204 / 205 / 304 不允许携带响应体。
      const nullBodyStatus = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
      return new Response(nullBodyStatus ? null : upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders
      });
    } catch (error) {
      console.error('[lanstock] 本地协议转发失败：', error instanceof Error ? error.name : typeof error);
      return new Response('本地服务暂时不可用', {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    }
  });
}

function configureSession(): void {
  const ses = session.defaultSession;

  // 只有本应用来源可以获得摄像头（扫码）权限；其余权限与来源一律拒绝。
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const requestingUrl = details.requestingUrl ?? '';
    const allowed = (permission === 'media' || permission === 'clipboard-sanitized-write') && isInternalUrl(requestingUrl);
    callback(allowed);
  });
  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return (permission === 'media' || permission === 'clipboard-sanitized-write') && isInternalUrl(requestingOrigin);
  });

  // 导出文件时弹出系统“另存为”对话框，而不是静默写入下载目录。
  ses.on('will-download', (_event, item) => {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
    const defaultPath = path.join(app.getPath('downloads'), item.getFilename());
    if (!win || win.isDestroyed()) {
      item.setSavePath(defaultPath);
      return;
    }
    const savePath = dialog.showSaveDialogSync(win, {
      title: '保存 LanStock 导出文件',
      defaultPath,
      buttonLabel: '保存'
    });
    if (!savePath) {
      item.cancel();
      return;
    }
    item.setSavePath(savePath);
  });
}

function openExternalIfSafe(url: string): void {
  if (isInternalUrl(url)) return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      void shell.openExternal(url);
    }
  } catch {
    // 非法 URL 直接忽略。
  }
}

function isAllowedInAppNavigation(url: string): boolean {
  return url === '' || url === 'about:blank' || isInternalUrl(url);
}

/**
 * 统一加固所有 webContents（主窗口、window.open 子窗口及后续创建的窗口）：
 * - 仅允许站内页面与 about:blank 在应用内导航/打开，外部地址交给系统浏览器；
 * - will-navigate / will-redirect 同时拦截主框架与子窗口的导航；
 * - OAuth 授权页等外部地址仍通过 openExternalIfSafe 在默认浏览器打开。
 */
function configureWebContents(webContents: Electron.WebContents): void {
  webContents.setWindowOpenHandler(({ url }) => {
    // 标签打印（src/lib/labels.ts）会打开 about:blank 弹窗并写入 A4 标签内容，允许该本地弹窗。
    if (isAllowedInAppNavigation(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 900,
          height: 720,
          parent: mainWindow ?? undefined,
          backgroundColor: '#ffffff',
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
          }
        }
      };
    }
    openExternalIfSafe(url);
    return { action: 'deny' };
  });
  const guardNavigation = (event: { preventDefault(): void }, url: string) => {
    if (isAllowedInAppNavigation(url)) return;
    event.preventDefault();
    openExternalIfSafe(url);
  };
  webContents.on('will-navigate', guardNavigation);
  webContents.on('will-redirect', guardNavigation);
}

/** 启动后仅提示一次上次自动更新失败原因（读取并删除日志，失败不阻塞窗口）。 */
async function reportLastInstallError(win: BrowserWindow): Promise<void> {
  try {
    const reason = await consumeInstallErrorLog(app.getPath('userData'));
    if (!reason || win.isDestroyed()) return;
    void dialog.showMessageBox(win, {
      type: 'error',
      title: '上次更新未完成',
      message: 'LanStock 上次自动更新失败，当前仍运行原版本。',
      detail: `失败原因：${reason}`
    });
  } catch {
    // 提示失败不应影响应用启动。
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#f4f1ea',
    title: APP_NAME,
    icon: resolveIconPath(),
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const win = mainWindow;
  win.webContents.once('did-finish-load', () => {
    void reportLastInstallError(win);
  });

  void win.loadURL(`${APP_ORIGIN}/`);
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [
        { role: 'about', label: '关于 LanStock' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 LanStock' },
        { role: 'hideOthers', label: '隐藏其他' },
        { type: 'separator' },
        { role: 'quit', label: '退出 LanStock' }
      ]
    });
  }
  template.push(
    {
      label: '文件',
      submenu: isMac ? [{ role: 'close', label: '关闭窗口' }] : [{ role: 'quit', label: '退出 LanStock' }]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新载入' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
        ...(app.isPackaged ? [] : [{ type: 'separator' as const }, { role: 'toggleDevTools' as const, label: '开发者工具' }])
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 LanStock',
          click: () => {
            void dialog.showMessageBox({
              type: 'info',
              title: '关于 LanStock',
              message: `${APP_NAME} ${app.getVersion()}`,
              detail: '本地优先、多端同步的电子元器件库存管理软件\nWindows · Linux · Android · Web'
            });
          }
        }
      ]
    }
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function bootstrap(): Promise<void> {
  app.setAppUserModelId(APP_ID);
  // 必须在任何窗口创建前注册：window.open 打开的子窗口同样继承导航与弹窗守卫。
  app.on('web-contents-created', (_event, contents) => {
    configureWebContents(contents);
  });
  await app.whenReady();

  const staticDir = resolveStaticDir();
  if (!fs.existsSync(path.join(staticDir, 'index.html'))) {
    dialog.showErrorBox('LanStock 无法启动', `找不到界面资源目录：${staticDir}\n请先运行 pnpm run build:desktop。`);
    app.quit();
    return;
  }

  try {
    embeddedServer = await startEmbeddedServer(staticDir);
  } catch (error) {
    dialog.showErrorBox('LanStock 无法启动', `内嵌本地服务启动失败：${error instanceof Error ? error.message : String(error)}`);
    app.quit();
    return;
  }

  registerAppProtocol();
  configureSession();
  buildMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

const userDataOverride = process.env.LANSTOCK_USER_DATA_DIR?.trim();
if (userDataOverride) app.setPath('userData', path.resolve(userDataOverride));

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', (event) => {
    if (!embeddedServer || shuttingDown) return;
    shuttingDown = true;
    event.preventDefault();
    const closing = embeddedServer;
    embeddedServer = null;
    void closing.close().finally(() => {
      app.quit();
    });
  });

  void bootstrap().catch((error: unknown) => {
    console.error('[lanstock] 启动失败：', error);
    dialog.showErrorBox('LanStock 无法启动', error instanceof Error ? error.message : String(error));
    app.quit();
  });
}
