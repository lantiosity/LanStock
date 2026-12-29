#!/usr/bin/env node
/**
 * 将 GitHub Release 的说明与小体积资产同步到 Gitee 发行版。
 *
 * 用法：
 *   node scripts/sync-gitee-release.mjs --tag v0.2.0-alpha.3
 *   node scripts/sync-gitee-release.mjs --tag v0.2.0-alpha.3 --dry-run
 *   pnpm run release:sync-gitee -- --tag v0.2.0-alpha.3
 *
 * 令牌：优先读取 GITEE_TOKEN；未设置时尝试从本机 git credential（gitee.com）读取，
 * 不会输出或写入令牌。Gitee 单个附件上限 100 MB：按资产实际大小筛选，超过限制的资产会被跳过，
 * 并在 Gitee 发行版说明中指引使用 GitHub Releases 与 LanStock 自动更新的镜像渠道。
 * Windows 完整包（原生 7z）通常超过上限，由 GitHub 官方 / 镜像提供；Linux 完整包（tar.xz）、
 * Windows / Linux OTA 增量包（tar.xz）与 Android APK 在不超过上限时可上传 Gitee。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS,
  describeUploadError,
  runWithConcurrency,
  uploadMultipartFile
} from './lib/gitee-upload.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GITEE_API = 'https://gitee.com/api/v5';
const GITHUB_API = 'https://api.github.com';
const DEFAULT_GITEE_REPO = 'ytisoitnal/lanstock';
const DEFAULT_GITHUB_REPO = 'lantiosity/LanStock';
const MAX_GITEE_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MIRROR_MARKER = '<!-- lanstock-gitee-mirror -->';
const METADATA_ASSETS = new Set(['SHA256SUMS.txt', 'manifest.json']);
const MAX_UPLOAD_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 5_000;
const SETTLE_CHECK_DELAY_MS = 2_000;
const DEFAULT_UPLOAD_CONCURRENCY = 4;

function printHelp() {
  console.log(
    [
      '用法：node scripts/sync-gitee-release.mjs [--tag vX.Y.Z] [--dry-run]',
      '',
      '选项：',
      '  --tag <tag>            GitHub / Gitee 版本标签；缺省为 package.json 的 v版本号',
      '  --gitee-repo <repo>    Gitee 仓库，默认 ytisoitnal/lanstock',
      '  --github-repo <repo>   GitHub 仓库，默认 lantiosity/LanStock',
      '  --release-dir <dir>    本地发布资产目录，默认 release/<version>',
      '  --dry-run              仅显示同步计划，不创建 / 修改 Gitee 发行版或上传附件',
      '',
      '令牌：优先 GITEE_TOKEN；否则尝试读取本机 gitee.com 的 Git 凭据。',
      `环境变量 GITEE_UPLOAD_CONCURRENCY：同时上传的附件数，默认 ${DEFAULT_UPLOAD_CONCURRENCY}（范围 1–6）。`,
      '限制：Gitee 单附件 100 MB，按实际大小筛选；超限资产（通常为 Windows 完整包）自动跳过并在发行版说明中提示，',
      '      Linux 完整包、OTA 增量包与 Android APK 在不超过上限时可上传 Gitee。'
    ].join('\n')
  );
}

function parseArgs(argv) {
  const args = {
    tag: '',
    giteeRepo: DEFAULT_GITEE_REPO,
    githubRepo: DEFAULT_GITHUB_REPO,
    releaseDir: '',
    dryRun: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--tag') args.tag = argv[++index] ?? '';
    else if (arg === '--gitee-repo') args.giteeRepo = argv[++index] ?? '';
    else if (arg === '--github-repo') args.githubRepo = argv[++index] ?? '';
    else if (arg === '--release-dir') args.releaseDir = argv[++index] ?? '';
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!args.tag) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    args.tag = `v${pkg.version}`;
  }
  if (!args.tag.startsWith('v')) args.tag = `v${args.tag}`;
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(args.tag)) {
    throw new Error(`版本标签格式不合法：${args.tag}`);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(args.giteeRepo)) throw new Error('--gitee-repo 必须为 owner/repo');
  if (!/^[\w.-]+\/[\w.-]+$/.test(args.githubRepo)) throw new Error('--github-repo 必须为 owner/repo');
  if (!args.releaseDir) args.releaseDir = path.join(ROOT, 'release', args.tag.slice(1));
  return args;
}

function formatMB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function resolveUploadConcurrency() {
  const raw = Number(process.env.GITEE_UPLOAD_CONCURRENCY);
  if (!Number.isInteger(raw) || raw < 1 || raw > 6) return DEFAULT_UPLOAD_CONCURRENCY;
  return raw;
}

function resolveGiteeToken() {
  const fromEnv = process.env.GITEE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const output = execFileSync('git', ['credential', 'fill'], {
      cwd: ROOT,
      input: 'protocol=https\nhost=gitee.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true
    });
    const passwordLine = output.split(/\r?\n/).find((line) => line.startsWith('password='));
    const token = passwordLine ? passwordLine.slice('password='.length).trim() : '';
    if (token) return token;
  } catch {
    // 忽略凭据读取错误，统一给出明确提示。
  }
  throw new Error(
    '缺少 GITEE_TOKEN，且本机 Git 凭据管理器中没有可用的 gitee.com 凭据；请设置 GITEE_TOKEN 或先完成 Gitee 登录'
  );
}

function giteeHeaders(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, Accept: 'application/json', ...extra };
}

async function giteeJson(url, token, init = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: giteeHeaders(token, init.headers),
      signal: AbortSignal.timeout(60_000)
    });
  } catch (error) {
    throw new Error(`Gitee API 请求失败（${describeUploadError(error)}）`);
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // 非 JSON 错误交给下面统一处理。
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object'
        ? String(payload.message || payload.error || '').slice(0, 160)
        : '';
    throw new Error(`Gitee API 请求失败（HTTP ${response.status}${message ? `：${message}` : ''}）`);
  }
  return payload;
}

async function fetchGitHubRelease(args) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'LanStock-Gitee-Release-Sync' };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const response = await fetch(
      `${GITHUB_API}/repos/${args.githubRepo}/releases/tags/${encodeURIComponent(args.tag)}`,
      { headers, signal: AbortSignal.timeout(30_000) }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data !== 'object' || !Array.isArray(data.assets)) throw new Error('响应格式无效');
    return data;
  } catch (error) {
    console.warn(`读取 GitHub 发行版失败（${error.message}），将使用本地发布目录与说明。`);
    return null;
  }
}

async function collectLocalFiles(dir) {
  const files = new Map();
  async function walk(current) {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && !files.has(entry.name)) {
        files.set(entry.name, full);
      }
    }
  }
  await walk(dir);
  return files;
}

function isReleaseAssetName(name) {
  if (METADATA_ASSETS.has(name)) return true;
  if (/^LanStock-.+-android-universal\.apk$/.test(name)) return true;
  // 完整包：Windows 新 7z / 旧 zip，Linux 新 tar.xz / 旧 tar.gz。
  if (/^LanStock-.+-windows-.+-portable\.(?:7z|zip)$/.test(name)) return true;
  if (/^LanStock-.+-linux-.+\.tar\.(?:xz|gz)$/.test(name)) return true;
  // OTA 增量包：Windows / Linux 均为 tar.xz，文件名携带实际 Electron 版本。
  if (/^LanStock-.+-(?:windows|linux)-.+-ota-electron[0-9A-Za-z.+-]+\.tar\.xz$/.test(name)) return true;
  return false;
}

async function buildAssetPlan(args, githubRelease, localFiles) {
  const entries = new Map();
  if (githubRelease) {
    for (const asset of githubRelease.assets) {
      if (!asset || typeof asset.name !== 'string' || !asset.name) continue;
      entries.set(asset.name, {
        name: asset.name,
        size: Number.isFinite(Number(asset.size)) && Number(asset.size) > 0 ? Math.trunc(Number(asset.size)) : 0,
        url: typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '',
        localPath: localFiles.get(asset.name) ?? ''
      });
    }
  } else {
    for (const [name, filePath] of localFiles) {
      if (!isReleaseAssetName(name)) continue;
      const stat = await fsp.stat(filePath);
      entries.set(name, { name, size: stat.size, url: '', localPath: filePath });
    }
  }
  for (const asset of entries.values()) {
    if (asset.localPath) {
      try {
        asset.size = (await fsp.stat(asset.localPath)).size;
      } catch {
        asset.localPath = '';
      }
    }
  }
  const priority = (name) =>
    name === 'SHA256SUMS.txt' ? 0 : name === 'manifest.json' ? 1 : name.endsWith('.apk') ? 2 : 3;
  return [...entries.values()].sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name));
}

async function ensureDownloadedAsset(asset, releaseDir) {
  if (asset.localPath) return asset.localPath;
  if (!asset.url || !asset.url.startsWith('https://github.com/')) return '';
  const directory = path.join(releaseDir, 'gitee-assets');
  await fsp.mkdir(directory, { recursive: true });
  const target = path.join(directory, asset.name);
  const temporary = `${target}.download`;
  console.log(`下载 GitHub 发布资产 ${asset.name}（${formatMB(asset.size)}）…`);
  const response = await fetch(asset.url, {
    headers: { Accept: 'application/octet-stream', 'User-Agent': 'LanStock-Gitee-Release-Sync' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20 * 60 * 1000)
  });
  if (!response.ok || !response.body) throw new Error(`下载 GitHub 资产失败（HTTP ${response.status}）`);
  const { Readable } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  try {
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary));
    const stat = await fsp.stat(temporary);
    if (asset.size > 0 && stat.size !== asset.size) {
      throw new Error(`下载的资产大小与 GitHub 清单不一致（${asset.name}）`);
    }
    await fsp.rename(temporary, target);
    asset.localPath = target;
    asset.size = stat.size;
    return target;
  } catch (error) {
    await fsp.rm(temporary, { force: true });
    throw error;
  }
}

function buildReleaseBody(baseBody, skippedAssets, args) {
  const cleaned = String(baseBody ?? '').split(MIRROR_MARKER)[0].trimEnd();
  const githubReleaseUrl = `https://github.com/${args.githubRepo}/releases/tag/${encodeURIComponent(args.tag)}`;
  const lines = [cleaned, '', MIRROR_MARKER, '---', '### Gitee 镜像说明'];
  if (skippedAssets.length > 0) {
    lines.push(
      `以下发布资产超过 Gitee 单附件 100 MB 限制，未上传到 Gitee：${skippedAssets
        .map((asset) => `\`${asset.name}\`（${formatMB(asset.size)}）`)
        .join('、')}。请从 [GitHub Releases](${githubReleaseUrl}) 下载（Windows 完整包通常超限，因而由 GitHub 官方 / 镜像提供），或直接使用 LanStock 自动更新（客户端在 Electron 版本匹配时优先选择 OTA 增量包，否则下载完整包）。未超过限制的资产（常规为 Linux 完整包、OTA 增量包与 Android APK）已同步至 Gitee，可作为自动更新的下载来源。`
    );
  } else {
    lines.push(
      '本发行版未超过 Gitee 单附件 100 MB 的发布资产（如 Linux 完整包、OTA 增量包、Android APK 与校验元数据）已同步至 Gitee，可作为 LanStock 自动更新的下载来源。'
    );
  }
  return lines.filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n').trim();
}

async function findGiteeRelease(args, token) {
  for (let page = 1; page <= 10; page += 1) {
    const payload = await giteeJson(
      `${GITEE_API}/repos/${args.giteeRepo}/releases?page=${page}&per_page=100&direction=desc`,
      token
    );
    if (!Array.isArray(payload)) throw new Error('Gitee 发行版列表返回了无法识别的数据');
    const found = payload.find((release) => release && release.tag_name === args.tag);
    if (found) return found;
    if (payload.length < 100) break;
  }
  return null;
}

async function listGiteeAttachments(args, token, releaseId) {
  const payload = await giteeJson(
    `${GITEE_API}/repos/${args.giteeRepo}/releases/${releaseId}/attach_files?per_page=100`,
    token
  );
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.attachments)) return payload.attachments;
  throw new Error('Gitee 附件列表返回了无法识别的数据');
}

function attachmentSize(attachment) {
  const size = Number(attachment?.size);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

function validateUploadResponse(asset, response) {
  let result = null;
  try {
    result = JSON.parse(response.body);
  } catch {
    // 非 JSON 响应体由下面统一报错。
  }
  const okStatus = response.status >= 200 && response.status < 300;
  const okPayload =
    result &&
    typeof result === 'object' &&
    (typeof result.name !== 'string' || result.name === asset.name) &&
    Boolean(result.id || result.name);
  if (!okStatus || !okPayload) {
    const message =
      result && typeof result === 'object' ? String(result.message || result.error || '').slice(0, 160) : '';
    const error = new Error(`上传附件失败（HTTP ${response.status}${message ? `：${message}` : ''}）`);
    error.nonRetryable = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
    throw error;
  }
  return result;
}

function createUploadProgressLogger(asset) {
  let nextMilestone = 25;
  let lastLogAt = Date.now();
  return ({ sent, total, percent }) => {
    const now = Date.now();
    if (percent >= nextMilestone) {
      if (percent >= 100) {
        console.log(`    … ${asset.name} 已发送 100%，等待 Gitee 处理…`);
        nextMilestone = Infinity;
      } else {
        console.log(`    … ${asset.name} 已发送 ${nextMilestone}%`);
        while (nextMilestone <= percent) nextMilestone += 25;
      }
      lastLogAt = now;
    } else if (now - lastLogAt >= 60_000) {
      console.log(`    … ${asset.name} 已发送 ${percent.toFixed(0)}%（${formatMB(sent)} / ${formatMB(total)}）`);
      lastLogAt = now;
    }
  };
}

async function uploadAttachmentWithRecovery(args, token, release, asset, localPath) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
    try {
      const response = await uploadMultipartFile({
        url: `${GITEE_API}/repos/${args.giteeRepo}/releases/${release.id}/attach_files`,
        token,
        filePath: localPath,
        fileName: asset.name,
        totalTimeoutMs: DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS,
        idleTimeoutMs: DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
        onProgress: createUploadProgressLogger(asset)
      });
      validateUploadResponse(asset, response);
      return;
    } catch (error) {
      lastError = error;
      console.warn(
        `  ! ${asset.name} 第 ${attempt}/${MAX_UPLOAD_ATTEMPTS} 次上传失败：${describeUploadError(error)}`
      );
      if (error && error.nonRetryable) throw error;

      // 上传可能已经在服务端完成但响应丢失；先等待片刻并查询远端，避免重复上传。
      console.log(`  … 等待 Gitee 处理并检查 ${asset.name} 是否已实际到达…`);
      await new Promise((resolve) => setTimeout(resolve, SETTLE_CHECK_DELAY_MS));
      try {
        const remoteAttachments = await listGiteeAttachments(args, token, release.id);
        const found = remoteAttachments.find((attachment) => attachment && attachment.name === asset.name);
        if (found) {
          const remoteSize = attachmentSize(found);
          if (remoteSize > 0 && remoteSize !== asset.size) {
            throw new Error(`Gitee 已存在同名但大小不同的附件 ${asset.name}，请先在 Gitee 发行版中删除后重试`);
          }
          console.log(`  + 已在 Gitee 检测到 ${asset.name}（${formatMB(asset.size)}），按已上传处理`);
          return;
        }
      } catch (checkError) {
        if (String(checkError.message).includes('同名但大小不同')) throw checkError;
        console.warn(`  ! 无法确认远端附件状态：${describeUploadError(checkError)}`);
      }

      if (attempt < MAX_UPLOAD_ATTEMPTS) {
        const delayMs = RETRY_BASE_DELAY_MS * attempt;
        console.log(`  … ${Math.round(delayMs / 1000)} 秒后重试 ${asset.name}`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError ?? new Error(`上传 ${asset.name} 失败`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // dry-run 只读取公开元数据并输出计划，不要求本机已登录 Gitee。
  const token = args.dryRun ? '' : resolveGiteeToken();
  const releaseDir = args.releaseDir;
  const localFiles = await collectLocalFiles(releaseDir);
  const githubRelease = await fetchGitHubRelease(args);
  const plan = await buildAssetPlan(args, githubRelease, localFiles);
  if (plan.length === 0) {
    throw new Error(`未在 ${releaseDir} 或 GitHub 发行版中找到可同步的发布资产`);
  }
  const baseBody =
    (githubRelease && typeof githubRelease.body === 'string' && githubRelease.body) ||
    (fs.existsSync(path.join(releaseDir, 'README.md')) ? await fsp.readFile(path.join(releaseDir, 'README.md'), 'utf8') : '');
  const skippedAssets = plan.filter(
    (asset) => asset.size > MAX_GITEE_ATTACHMENT_BYTES || (asset.size <= 0 && !asset.localPath)
  );
  const uploadable = plan.filter((asset) => !skippedAssets.includes(asset));
  const title =
    (githubRelease && typeof githubRelease.name === 'string' && githubRelease.name) || `LanStock ${args.tag.slice(1)}`;
  const prerelease =
    githubRelease && typeof githubRelease.prerelease === 'boolean'
      ? githubRelease.prerelease
      : args.tag.includes('-');
  const targetCommitish =
    (githubRelease && typeof githubRelease.target_commitish === 'string' && githubRelease.target_commitish) || 'main';
  const body = buildReleaseBody(baseBody, skippedAssets, args);

  console.log(`版本标签：${args.tag}`);
  console.log(`Gitee 仓库：${args.giteeRepo}`);
  console.log(`发布说明：${title}（${prerelease ? '预发布' : '正式版'}）`);
  console.log('同步计划：');
  for (const asset of plan) {
    if (skippedAssets.includes(asset)) {
      console.log(`  - 跳过 ${asset.name}（${asset.size > 0 ? formatMB(asset.size) : '大小未知'}，超过 Gitee 100 MB 单附件限制）`);
    } else {
      console.log(`  + 上传 ${asset.name}（${formatMB(asset.size)}）`);
    }
  }
  if (args.dryRun) {
    console.log('dry-run：未创建 / 修改 Gitee 发行版，也未上传附件。');
    return;
  }

  let release = await findGiteeRelease(args, token);
  if (!release) {
    console.log('Gitee 尚无该版本发行版，正在创建…');
    const form = new URLSearchParams({
      tag_name: args.tag,
      name: title,
      body,
      prerelease: String(prerelease),
      target_commitish: targetCommitish
    });
    release = await giteeJson(`${GITEE_API}/repos/${args.giteeRepo}/releases`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
  } else {
    console.log(`Gitee 已存在发行版 v${String(release.tag_name).replace(/^v/i, '')}，更新说明与属性…`);
    const form = new URLSearchParams({
      tag_name: args.tag,
      name: title,
      body,
      prerelease: String(prerelease)
    });
    const updated = await giteeJson(
      `${GITEE_API}/repos/${args.giteeRepo}/releases/${release.id}`,
      token,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      }
    );
    if (updated && typeof updated === 'object') release = { ...release, ...updated };
  }
  if (!release || !release.id) throw new Error('未能取得 Gitee 发行版 ID');
  console.log(`Gitee 发行版已准备：https://gitee.com/${args.giteeRepo}/releases/tag/${encodeURIComponent(args.tag)}`);

  let attachments = await listGiteeAttachments(args, token, release.id);
  const pendingUploads = [];
  for (const asset of uploadable) {
    const existing = attachments.find((attachment) => attachment && attachment.name === asset.name);
    if (existing) {
      const existingSize = attachmentSize(existing);
      if (existingSize > 0 && existingSize !== asset.size) {
        throw new Error(`Gitee 已存在同名但大小不同的附件 ${asset.name}，请先在 Gitee 发行版中删除后重试`);
      }
      console.log(`  = 已存在 ${asset.name}，跳过`);
      continue;
    }
    const localPath = await ensureDownloadedAsset(asset, releaseDir);
    if (!localPath) {
      console.warn(`  ? 缺少本地文件且无 GitHub 下载地址，跳过 ${asset.name}`);
      continue;
    }
    pendingUploads.push({ asset, localPath });
  }

  let uploadedCount = 0;
  const failures = [];
  const concurrency = resolveUploadConcurrency();
  if (pendingUploads.length > 0) {
    console.log(`待上传 ${pendingUploads.length} 个附件，并发数 ${Math.min(concurrency, pendingUploads.length)}。`);
  }
  await runWithConcurrency(pendingUploads, concurrency, async ({ asset, localPath }) => {
    try {
      await uploadAttachmentWithRecovery(args, token, release, asset, localPath);
      uploadedCount += 1;
      console.log(`  + 已上传 ${asset.name}（${formatMB(asset.size)}）`);
    } catch (error) {
      failures.push({ asset, error });
      console.error(`  ! 上传失败 ${asset.name}：${describeUploadError(error)}`);
    }
  });
  if (failures.length > 0) {
    failures.sort((a, b) => a.asset.name.localeCompare(b.asset.name));
    throw new Error(
      `仍有 ${failures.length} 个附件上传失败：${failures
        .map(({ asset, error }) => `${asset.name}（${describeUploadError(error)}）`)
        .join('；')}`
    );
  }

  attachments = await listGiteeAttachments(args, token, release.id);
  for (const asset of uploadable) {
    const found = attachments.find((attachment) => attachment && attachment.name === asset.name);
    if (!found) throw new Error(`上传后未在 Gitee 附件列表中找到 ${asset.name}`);
  }
  console.log(`同步完成：新上传 ${uploadedCount} 个附件，跳过 ${skippedAssets.length} 个大体积资产。`);
  if (skippedAssets.length > 0) {
    console.log(
      `注意：${skippedAssets.map((asset) => asset.name).join('、')} 超过 Gitee 100 MB 单附件限制，未上传；客户端会自动回退到 GitHub 官方 / 镜像下载这些资产（Windows 完整包通常超限，Linux 完整包、OTA 增量包与 Android APK 在不超过限制时可上传 Gitee）。`
    );
  }
}

main().catch((error) => {
  console.error(`Gitee 发行版同步失败：${describeUploadError(error)}`);
  process.exitCode = 1;
});
