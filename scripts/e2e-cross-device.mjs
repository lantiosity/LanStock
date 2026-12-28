/**
 * 跨端真实同步演练：Windows 桌面应用（Electron） ↔ Android 模拟器（签名 APK）。
 *
 * 使用 scripts/fake-git-server.mjs 在本机启动一个 GitHub REST 兼容上游，并通过
 * 测试构建的 Git 基址覆盖，让 Windows 端与 Android 端像访问真实 GitHub 一样完成：
 *   验证令牌 → 创建私有仓库 → 端到端加密上传 → 第二设备绑定并拉取 →
 *   离线各自新增 → 双向合并 → 两端数据一致 → 远端保持密文 → Android 重启持久化。
 *
 * 前置条件：
 *   - Android 模拟器已启动（adb 设备在线）；
 *   - build/android-e2e/lanstock-e2e-debug.apk 已按联调配置构建（Git 基址 http://127.0.0.1:19555、
 *     cleartext 允许、WebView 调试开启）；
 *   - Electron 开发构建（dist-electron + dist-desktop/main.cjs）为最新。
 * 用法：node scripts/e2e-cross-device.mjs
 */
import { _electron as electron, chromium, expect as baseExpect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakeGitServer } from './fake-git-server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
// 模拟器冷启动时 WebView 首次渲染/路由切换可能较慢，统一放宽断言等待时间。
const expect = baseExpect.configure({ timeout: 30_000 });
const PASS = 'lanstock-sync-pass-2026';
const REPO = 'lanstock-cross-sync';
const GIT_PORT = 19555;
const E2E_APK = path.join(ROOT, 'build', 'android-e2e', 'lanstock-e2e-debug.apk');
const RESULTS_DIR = path.join(ROOT, 'test-results');
const SHOTS_DIR = path.join(ROOT, 'docs', 'screenshots');
const androidSdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
const sdkAdb = androidSdk
  ? path.join(androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
  : '';
const ADB = process.env.ADB_PATH || (sdkAdb && fs.existsSync(sdkAdb) ? sdkAdb : 'adb');
const REMOTE = `http://127.0.0.1:${GIT_PORT}`;
const TOKEN = 'ghp_e2e_cross_device_token_2026';

function adb(args, options = {}) {
  const result = spawnSync(ADB, args, { encoding: 'utf8', timeout: 60000, ...options });
  if (result.status !== 0) {
    throw new Error(`adb ${args.join(' ')} 失败（${result.status}）：${result.stderr || result.stdout}`);
  }
  return (result.stdout ?? '').trim();
}

async function openRoute(page, route) {
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#${route.startsWith('/') ? route : `/${route}`}`);
  await page.waitForTimeout(300);
}

async function waitForDemoOrEmpty(page) {
  await expect(page.getByRole('heading', { level: 1 })).toContainText('把每一颗元件', { timeout: 30_000 });
}

async function verifyAccount(page) {
  await page.locator('#sync-token').fill(TOKEN);
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page.locator('.account-card')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.account-card')).toContainText('lan-dev');
}

async function createAndConnect(page) {
  await verifyAccount(page);
  await page.locator('#sync-repo-name').fill(REPO);
  await page.locator('#sync-pass').fill(PASS);
  await page.locator('#sync-pass2').fill(PASS);
  await page.getByRole('button', { name: /创建私有仓库并开始同步/ }).click();
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 30_000 });
}

async function joinExisting(page) {
  await verifyAccount(page);
  await page.locator('.segmented-tabs').getByRole('tab', { name: /绑定已有仓库/ }).click();
  await page.locator('#sync-existing-repo').fill(`lan-dev/${REPO}`);
  await page.locator('#sync-pass').fill(PASS);
  await page.locator('#sync-pass2').fill(PASS);
  await page.getByRole('button', { name: /绑定仓库并开始同步/ }).click();
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 30_000 });
}

async function disableAutoSync(page) {
  const sw = page.getByRole('switch', { name: '自动同步' });
  await expect(sw).toBeVisible({ timeout: 15_000 });
  if ((await sw.getAttribute('aria-checked')) === 'true') {
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
    await page.waitForTimeout(400);
  }
}

async function syncNowAndWait(page) {
  await expect(page.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
  const before = await page.locator('.sync-log-row').count();
  await page.getByRole('button', { name: '立即同步' }).click();
  await page.waitForFunction(
    (previous) => document.querySelectorAll('.sync-log-row').length > previous,
    before,
    { timeout: 60_000 }
  );
  await expect(page.locator('.sync-status-copy strong')).toHaveText('所有设备数据已同步', { timeout: 30_000 });
  await page.waitForTimeout(500);
}

async function addManualItem(page, item, { mobile = false } = {}) {
  await openRoute(page, '/inbound/manual');
  await page.locator('#manual-mpn').fill(item.mpn);
  await page.locator('#manual-qty').fill(String(item.qty));
  await page.locator('#manual-cost').fill(String(item.unitCost));
  await page.locator('#manual-loc').fill(item.location);
  await page.locator('#manual-batch').fill(item.batch);
  await page.locator('#manual-category').selectOption({ label: item.category });
  await page.locator('.form-actions .btn-primary').click();
  await expect(page.locator('.drawer-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.drawer-panel')).toContainText(item.mpn);
  if (mobile) {
    await page.locator('.drawer-panel').getByRole('button', { name: '关闭' }).click();
  } else {
    await page.keyboard.press('Escape');
  }
  await expect(page.locator('.drawer-panel')).toBeHidden({ timeout: 10_000 });
}

async function workspaceCount(page) {
  return (await page.locator('.workspace-count').innerText()).trim();
}

async function connectAndroidWebView() {
  adb(['reverse', 'tcp:19555', 'tcp:19555']);
  for (const attempt of [0, 1]) {
    try {
      const pid = adb(['shell', 'pidof', 'cn.lanstock.app']);
      adb(['forward', '--remove-all']);
      adb(['forward', 'tcp:9222', `localabstract:webview_devtools_remote_${pid}`]);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
      const pages = browser.contexts().flatMap((ctx) => ctx.pages());
      let page = pages.find((candidate) => candidate.url().includes('localhost'));
      if (!page) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const again = browser.contexts().flatMap((ctx) => ctx.pages());
        page = again.find((candidate) => candidate.url().includes('localhost'));
      }
      if (page) {
        await page.waitForLoadState('domcontentloaded');
        return { browser, page, pid };
      }
      await browser.close().catch(() => {});
    } catch (error) {
      if (attempt === 1) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('无法连接 Android WebView DevTools');
}

async function launchAndroid() {
  adb(['shell', 'am', 'force-stop', 'cn.lanstock.app']);
  adb(['shell', 'monkey', '-p', 'cn.lanstock.app', '-c', 'android.intent.category.LAUNCHER', '1']);
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const pid = spawnSync(ADB, ['shell', 'pidof', 'cn.lanstock.app'], { encoding: 'utf8' }).stdout.trim();
    const unix = spawnSync(ADB, ['shell', 'cat', '/proc/net/unix'], { encoding: 'utf8' }).stdout;
    if (pid && unix.includes(`webview_devtools_remote_${pid}`)) break;
  }
  const session = await connectAndroidWebView();
  // 冷启动模拟器偶尔因系统繁忙弹出“应用无响应”对话框；自动点击“等待”并给 WebView 更长的首次渲染时间。
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await session.page.locator('h1').count()) > 0) break;
    const dumped = spawnSync(ADB, ['shell', 'uiautomator', 'dump', '/sdcard/lanstock-anr.xml'], {
      encoding: 'utf8',
      timeout: 15000
    });
    if (dumped.status === 0) {
      const xml =
        spawnSync(ADB, ['shell', 'cat', '/sdcard/lanstock-anr.xml'], { encoding: 'utf8', timeout: 15000 }).stdout ?? '';
      if (/没有响应|isn't responding/.test(xml)) {
        const match = xml.match(/text="(?:等待|Wait)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
        if (match) {
          const x = Math.round((Number(match[1]) + Number(match[3])) / 2);
          const y = Math.round((Number(match[2]) + Number(match[4])) / 2);
          adb(['shell', 'input', 'tap', String(x), String(y)]);
          console.log('dismissed Android ANR dialog (tap 等待)');
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  await expect(session.page.locator('h1').first()).toBeVisible({ timeout: 60_000 });
  return session;
}

async function main() {
  if (!fs.existsSync(E2E_APK)) throw new Error(`缺少联调 APK：${E2E_APK}`);
  await fsp.mkdir(RESULTS_DIR, { recursive: true });
  await fsp.mkdir(SHOTS_DIR, { recursive: true });

  const fake = createFakeGitServer({ validToken: TOKEN });
  let electronApp;
  let androidSession;
  let pageA;
  let pageB;
  const summary = { startedAt: new Date().toISOString(), steps: [], pass: false };
  const step = async (name, action) => {
    const started = Date.now();
    await action();
    summary.steps.push({ name, ms: Date.now() - started });
    console.log(`✓ ${name}`);
  };
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-cross-desktop-'));
  const failedShots = async () => {
    if (pageA) await pageA.screenshot({ path: path.join(RESULTS_DIR, 'cross-fail-windows.png') }).catch(() => {});
    if (pageB) await pageB.screenshot({ path: path.join(RESULTS_DIR, 'cross-fail-android.png') }).catch(() => {});
  };

  try {
    const port = await fake.start(GIT_PORT, '127.0.0.1');
    if (port !== GIT_PORT) throw new Error(`模拟 Git 端口异常：${port}`);
    console.log(`fake GitHub listening at ${REMOTE}`);

    // 准备 Windows 桌面端与全新 Android 设备
    adb(['install', '-r', E2E_APK], { timeout: 240000 });
    adb(['shell', 'pm', 'clear', 'cn.lanstock.app']);
    adb(['reverse', 'tcp:19555', 'tcp:19555']);
    electronApp = await electron.launch({
      args: ['.'],
      cwd: ROOT,
      env: { ...process.env, LANSTOCK_USER_DATA_DIR: userData, LANSTOCK_GIT_API_BASE_GITHUB: REMOTE },
      timeout: 60_000
    });
    pageA = await electronApp.firstWindow({ timeout: 45_000 });
    pageA.on('pageerror', (error) => console.log('WINDOWS PAGEERROR', error.message));
    await pageA.waitForLoadState('domcontentloaded');
    await waitForDemoOrEmpty(pageA);
    const desktopInfo = await electronApp.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch
    }));
    summary.windows = desktopInfo;
    console.log('Windows desktop:', JSON.stringify(desktopInfo));

    androidSession = await launchAndroid();
    pageB = androidSession.page;
    pageB.on('pageerror', (error) => console.log('ANDROID PAGEERROR', error.message));
    await waitForDemoOrEmpty(pageB);
    summary.android = {
      model: adb(['shell', 'getprop', 'ro.product.model']),
      release: adb(['shell', 'getprop', 'ro.build.version.release']),
      abi: adb(['shell', 'getprop', 'ro.product.cpu.abi'])
    };
    console.log('Android device:', JSON.stringify(summary.android));

    await step('Windows：载入演示数据（13 条库存）并进入同步中心', async () => {
      await pageA.getByRole('button', { name: /载入演示数据/ }).first().click();
      await expect(pageA.locator('.demo-banner')).toBeVisible({ timeout: 30_000 });
      await pageA.waitForFunction(() => document.querySelector('.workspace-count')?.textContent === '13', null, {
        timeout: 30_000
      });
      await openRoute(pageA, '/sync');
      await expect(pageA.locator('#sync-token')).toBeVisible();
    });

    await step('Windows：登录模拟 GitHub、创建私有仓库并首次加密上传', async () => {
      await createAndConnect(pageA);
      const repo = fake.repos.get(REPO);
      expect(repo, '模拟上游应已创建仓库').toBeTruthy();
      const file = repo.files.get('lanstock-sync.json');
      expect(file, '远端应已有 lanstock-sync.json').toBeTruthy();
      expect(file.content).toContain('"encrypted":true');
      expect(file.content).not.toContain('STM32F103C8T6');
      expect(file.content).not.toContain(PASS);
      await expect(pageA.locator('.device-row')).toHaveCount(1);
      await expect(pageA.locator('.sync-log-row').first()).toContainText('初始化云端');
      summary.firstRemoteLength = file.content.length;
      await disableAutoSync(pageA);
      await pageA.screenshot({ path: path.join(SHOTS_DIR, 'desktop-sync-connected.png') });
      console.log(`remote ciphertext length=${file.content.length}`);
    });

    await step('Android：全新设备登录并绑定同一私有仓库，拉取 Windows 的 13 条库存', async () => {
      await openRoute(pageB, '/sync');
      await expect(pageB.locator('#sync-token')).toBeVisible();
      await joinExisting(pageB);
      await pageB.waitForFunction(() => document.querySelector('.workspace-count')?.textContent === '13', null, {
        timeout: 30_000
      });
      expect(await workspaceCount(pageB)).toBe('13');
      await disableAutoSync(pageB);
      await pageB.screenshot({ path: path.join(SHOTS_DIR, 'android-sync-connected.png') });
      await openRoute(pageB, '/inventory');
      await expect(pageB.locator('.inv-card')).toHaveCount(13, { timeout: 20_000 });
      await expect(pageB.locator('.inv-card', { hasText: 'STM32F103C8T6' })).toContainText('6');
      await pageB.screenshot({ path: path.join(SHOTS_DIR, 'android-inventory.png') });
      console.log('Android pulled 13 inventory items from Windows');
    });

    const encryptedBeforeOffline = fake.repos.get(REPO).files.get('lanstock-sync.json').content;
    await step('两台设备离线各自新增一个物料（自动同步已关闭）', async () => {
      await openRoute(pageA, '/inbound/manual');
      await addManualItem(pageA, {
        mpn: 'OFFLINE-A-01',
        qty: 5,
        unitCost: 1.5,
        location: 'Z-01',
        batch: 'SYNC-A',
        category: '电阻'
      });
      await openRoute(pageB, '/inbound/manual');
      await addManualItem(
        pageB,
        { mpn: 'OFFLINE-B-02', qty: 7, unitCost: 2, location: 'Z-02', batch: 'SYNC-B', category: '电容' },
        { mobile: true }
      );
      await expect(pageA.locator('.workspace-count')).toHaveText('14');
      await expect(pageB.locator('.workspace-count')).toHaveText('14');
      const stillSame = fake.repos.get(REPO).files.get('lanstock-sync.json').content === encryptedBeforeOffline;
      expect(stillSame, '离线新增不应改变远端（自动同步已关闭）').toBe(true);
    });

    await step('Windows 先同步：上传自己的离线新增（远端保持密文）', async () => {
      await openRoute(pageA, '/sync');
      await syncNowAndWait(pageA);
      const content = fake.repos.get(REPO).files.get('lanstock-sync.json').content;
      expect(content).toContain('"encrypted":true');
      expect(content).not.toContain('OFFLINE-A-01');
      expect(content).not.toContain('OFFLINE-B-02');
      expect(content).not.toBe(encryptedBeforeOffline);
    });

    await step('Android 同步：拉取 Windows 离线新增，并上传自己的离线新增', async () => {
      await openRoute(pageB, '/sync');
      await syncNowAndWait(pageB);
      await pageB.waitForFunction(() => document.querySelector('.workspace-count')?.textContent === '15', null, {
        timeout: 30_000
      });
      await expect(pageB.locator('.sync-status-copy p')).toContainText('新增 1 个物料');
      await expect(pageB.locator('.sync-log-row').first()).toContainText('双向合并');
      const content = fake.repos.get(REPO).files.get('lanstock-sync.json').content;
      expect(content).toContain('"encrypted":true');
      expect(content).not.toContain('OFFLINE-A-01');
      expect(content).not.toContain('OFFLINE-B-02');
    });

    await step('Windows 再次同步：拉取 Android 的离线新增，两端最终一致（15 条）', async () => {
      await openRoute(pageA, '/sync');
      await syncNowAndWait(pageA);
      await expect(pageA.locator('.sync-status-copy p')).toContainText('新增 1 个物料');
      await expect(pageA.locator('.device-row')).toHaveCount(2);
      await expect(pageA.locator('.device-row.is-current')).toContainText('本机');
      await expect(pageA.locator('.workspace-count')).toHaveText('15', { timeout: 20_000 });
      expect(await workspaceCount(pageB)).toBe('15');
      await expect(pageA.locator('.sync-log-row').first()).toContainText('流水');
      await expect(pageA.locator('.sync-info-tile').first()).toContainText('流水并集');
      const content = fake.repos.get(REPO).files.get('lanstock-sync.json').content;
      expect(content).toContain('"encrypted":true');
      expect(content).not.toContain('OFFLINE-A-01');
      expect(content).not.toContain('OFFLINE-B-02');
      expect(content).not.toContain('STM32F103C8T6');
      await pageA.screenshot({ path: path.join(SHOTS_DIR, 'desktop-sync-connected.png') });
    });

    await step('两端库存数据核对：Windows 与 Android 均拥有彼此的离线物料', async () => {
      await openRoute(pageA, '/inventory');
      await expect(pageA.locator('.inventory-row')).toHaveCount(15, { timeout: 20_000 });
      await pageA.locator('.inventory-filters .filter-search input').fill('OFFLINE-B-02');
      await expect(pageA.locator('.inventory-row')).toHaveCount(1);
      await expect(pageA.locator('.inventory-row .stock-cell-top strong')).toHaveText(/7/);
      await expect(pageA.locator('.inventory-row')).toContainText('Z-02');
      await pageA.locator('.inventory-filters .filter-search input').fill('OFFLINE-A-01');
      await expect(pageA.locator('.inventory-row')).toHaveCount(1);
      await expect(pageA.locator('.inventory-row .stock-cell-top strong')).toHaveText(/5/);

      await openRoute(pageB, '/inventory');
      await expect(pageB.locator('.inv-card')).toHaveCount(15, { timeout: 20_000 });
      await pageB.locator('.inventory-filters .filter-search input').fill('OFFLINE-A-01');
      await expect(pageB.locator('.inv-card')).toHaveCount(1);
      await expect(pageB.locator('.inv-card')).toContainText('Z-01');
      await expect(pageB.locator('.inv-card')).toContainText('5');
      await pageB.locator('.inventory-filters .filter-search input').fill('OFFLINE-B-02');
      await expect(pageB.locator('.inv-card')).toHaveCount(1);
      await expect(pageB.locator('.inv-card')).toContainText('Z-02');
      await expect(pageB.locator('.inv-card')).toContainText('7');
    });

    await step('Android 强制停止并重启：本地库存（15 条）与同步配置持久保留', async () => {
      await fsp.writeFile(path.join(RESULTS_DIR, 'cross-sync-summary.json'), JSON.stringify(summary, null, 2));
      await pageB.locator('.inventory-filters .filter-search input').fill('');
      await androidSession.browser.close().catch(() => {});
      adb(['shell', 'am', 'force-stop', 'cn.lanstock.app']);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      androidSession = await launchAndroid();
      pageB = androidSession.page;
      await pageB.waitForFunction(() => document.querySelector('.workspace-count')?.textContent === '15', null, {
        timeout: 30_000
      });
      await expect(pageB.locator('.workspace-count')).toHaveText('15');
      await openRoute(pageB, '/inventory');
      await expect(pageB.locator('.inv-card')).toHaveCount(15, { timeout: 20_000 });
      await pageB.locator('.inventory-filters .filter-search input').fill('OFFLINE-A-01');
      await expect(pageB.locator('.inv-card')).toHaveCount(1);
      await expect(pageB.locator('.inv-card')).toContainText('Z-01');
      await pageB.locator('.inventory-filters .filter-search input').fill('');
      await pageB.screenshot({ path: path.join(SHOTS_DIR, 'android-inventory.png') });
      await openRoute(pageB, '/sync');
      await expect(pageB.locator('.connected-hero')).toBeVisible({ timeout: 20_000 });
      await pageB.waitForTimeout(500);
      await pageB.screenshot({ path: path.join(SHOTS_DIR, 'android-sync-connected.png') });
    });

    summary.pass = true;
    summary.finishedAt = new Date().toISOString();
    const remoteFile = fake.repos.get(REPO).files.get('lanstock-sync.json');
    summary.remote = {
      repo: REPO,
      file: 'lanstock-sync.json',
      length: remoteFile.content.length,
      sha256: crypto.createHash('sha256').update(remoteFile.content).digest('hex'),
      encrypted: remoteFile.content.includes('"encrypted":true'),
      requests: fake.requests.length
    };
    await fsp.writeFile(path.join(RESULTS_DIR, 'cross-sync-summary.json'), JSON.stringify(summary, null, 2));
    console.log('\nCROSS_DEVICE_SYNC_PASS');
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    await failedShots();
    summary.error = error instanceof Error ? error.stack || error.message : String(error);
    await fsp.writeFile(path.join(RESULTS_DIR, 'cross-sync-summary.json'), JSON.stringify(summary, null, 2));
    console.error('\nCROSS_DEVICE_SYNC_FAIL');
    throw error;
  } finally {
    await pageA?.context().browser()?.close().catch(() => {});
    await electronApp?.close().catch(() => {});
    await androidSession?.browser.close().catch(() => {});
    await fake.close().catch(() => {});
    await fsp.rm(userData, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
