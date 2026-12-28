/**
 * LanStock 后端入口。
 *
 * 读取环境变量 PORT（默认 8787）与 HOST（默认 0.0.0.0），启动 Express 服务并打印
 * localhost 与网卡 IPv4 访问地址；收到 SIGINT / SIGTERM 时优雅关闭。
 * 仅当作为入口文件直接运行时才会监听端口；被其它模块 import 时只导出工具函数。
 */
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_VERSION, createApp } from './app';
import { oauthClientIdsFromEnv } from './oauth';
import { createServerStorage, type ServerStorageService } from './storage';
import { getLocalSystemIdentity } from './system-identity';

export const DEFAULT_PORT = 8787;
export const DEFAULT_HOST = '0.0.0.0';

/** 项目根目录：server/index.ts 与编译产物 dist-server/index.js 都位于根目录下一层。 */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DOTENV_PATH = path.join(PROJECT_ROOT, '.env');

/**
 * 加载项目根目录的 .env（存在时）。已存在的进程环境变量优先，不会被 .env 覆盖；
 * 文件不存在或读取失败不阻断启动。仅在作为入口运行时调用，避免影响测试进程环境。
 */
export function loadDotEnv(filePath: string = DOTENV_PATH): boolean {
  if (typeof process.loadEnvFile !== 'function') return false;
  if (!fs.existsSync(filePath)) return false;
  try {
    process.loadEnvFile(filePath);
    return true;
  } catch (error) {
    console.warn(`加载 .env 失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** 解析 PORT：缺省 / 非法值回落到 8787；允许 0（随机端口，便于测试）。 */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0 || value > 65535) return DEFAULT_PORT;
  return value;
}

/** 解析 HOST：缺省或空白回落到 0.0.0.0。 */
export function normalizeHost(raw: string | undefined): string {
  const host = (raw ?? '').trim();
  return host || DEFAULT_HOST;
}

/** 收集本机非回环 IPv4 地址（用于打印局域网访问地址）。 */
export function collectLanIPv4Addresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      const family: string | number = info.family as string | number;
      const isIPv4 = family === 'IPv4' || family === 4;
      if (!isIPv4 || info.internal) continue;
      if (!addresses.includes(info.address)) addresses.push(info.address);
    }
  }
  return addresses;
}

export interface AccessUrls {
  local: string[];
  lan: string[];
}

/** 计算启动后打印的访问地址：通配监听时给出 localhost 与全部网卡 IPv4。 */
export function describeAccessUrls(
  port: number,
  host: string,
  lanAddresses: string[] = collectLanIPv4Addresses()
): AccessUrls {
  const normalized = host.trim().toLowerCase();
  if (normalized === '' || normalized === '0.0.0.0' || normalized === '::' || normalized === '[::]') {
    return {
      local: [`http://localhost:${port}`],
      lan: lanAddresses.map((ip) => `http://${ip}:${port}`)
    };
  }
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]') {
    return { local: [`http://localhost:${port}`], lan: [] };
  }
  // 绑定到指定网卡地址时，localhost 不可达，只打印实际监听地址。
  const printableHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return { local: [`http://${printableHost}:${port}`], lan: [] };
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  log?: (line: string) => void;
  /** 可选注入的团队服务器存储服务；默认按环境变量创建 */
  storage?: ServerStorageService;
}

/** 创建应用并开始监听；返回 http.Server（测试可直接 close）。 */
export function startServer(options: StartServerOptions = {}): Server {
  const port = options.port ?? parsePort(process.env.PORT);
  const host = options.host ?? normalizeHost(process.env.HOST);
  const log = options.log ?? ((line: string) => console.log(line));

  const storage =
    options.storage ??
    createServerStorage({
      token: process.env.LANSTOCK_STORAGE_TOKEN,
      dir: process.env.LANSTOCK_STORAGE_DIR,
      name: process.env.LANSTOCK_STORAGE_NAME
    });
  const app = createApp({
    ...(options.staticDir !== undefined ? { staticDir: options.staticDir } : {}),
    oauthClientIds: oauthClientIdsFromEnv(process.env),
    systemIdentity: getLocalSystemIdentity(),
    storage
  });
  const server = app.listen(port, host, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address !== null ? address.port : port;
    const urls = describeAccessUrls(actualPort, host);
    log(`LanStock 服务已启动（v${APP_VERSION}）`);
    for (const url of urls.local) log(`  本机访问：${url}`);
    for (const url of urls.lan) log(`  局域网访问：${url}`);
    if (urls.lan.length === 0 && (host === '0.0.0.0' || host === '::')) {
      log('  未检测到可用的局域网 IPv4 地址，仅本机可访问');
    }
    const storageStatus = storage.status();
    if (storageStatus.enabled) log(`  团队服务器存储：${storageStatus.name}`);
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用，请设置环境变量 PORT 指定其它端口后重试`);
    } else if (error.code === 'EACCES') {
      console.error(`没有权限监听端口 ${port}，请通过环境变量 PORT 更换端口后重试`);
    } else {
      console.error(`服务启动失败：${error.message}`);
    }
    process.exitCode = 1;
  });

  return server;
}

/** 注册 SIGINT / SIGTERM 优雅关闭：停止接收新连接，等待在途请求结束；超时则强制退出。 */
export function registerShutdown(server: Server, log: (line: string) => void = console.log): void {
  let closing = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (closing) return;
    closing = true;
    log(`收到 ${signal}，正在关闭服务…`);
    const forceTimer = setTimeout(() => {
      console.error('服务关闭超时，强制退出');
      server.closeAllConnections?.();
      process.exit(1);
    }, 10_000);
    forceTimer.unref?.();
    server.close((error?: Error) => {
      clearTimeout(forceTimer);
      if (error) {
        console.error(`关闭服务时出现错误：${error.message}`);
        process.exitCode = 1;
      } else {
        log('服务已安全关闭');
      }
    });
    // 主动关闭空闲的 keep-alive 连接，避免它们阻塞 close 回调。
    server.closeIdleConnections?.();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

/** 判断当前模块是否被直接运行（兼容 tsx server/index.ts 与 node dist-server/index.mjs）。 */
export function isDirectExecution(
  argv: string[] = process.argv,
  moduleUrl: string = import.meta.url
): boolean {
  const entry = argv[1];
  if (!entry) return false;
  try {
    const selfPath = fileURLToPath(moduleUrl);
    if (path.resolve(entry) === path.resolve(selfPath)) return true;
    return fs.realpathSync(entry) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

const isMainModule = isDirectExecution();

if (isMainModule) {
  loadDotEnv();
  const server = startServer();
  registerShutdown(server);
}
