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
 *
 * 校验策略：
 * - GitHub API 可用时，资产大小与 SHA-256 只以 GitHub 元数据（asset.size / asset.digest）为准，
 *   缺少 digest 时才从 GitHub 官方 SHA256SUMS.txt 补全；本地同名文件只作为候选来源，
 *   必须通过大小与 SHA-256 校验才会被上传，否则从 GitHub 重新下载校验（下载失败则报错）。
 * - GitHub API 不可用时，回退到本地 manifest.json / SHA256SUMS.txt 的校验值；没有可信校验值的
 *   文件会被拒绝，不会上传未知内容。
 * - Gitee 已存在同名附件时，先比较大小与摘要；大小相同但摘要未知时流式下载并计算 SHA-256，
 *   只有内容一致才跳过，否则删除旧附件后重新上传。下载缓存写入操作系统临时目录并在结束时清理，
 *   不再写入 release/<version>/gitee-assets/。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS,
  DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS,
  buildAssetPlan,
  collectReleaseFiles,
  describeUploadError,
  evaluateGiteeAttachment,
  hashRemoteContent,
  resolveVerifiedAssetSource,
  runWithConcurrency,
  syncGiteeAsset,
  uploadMultipartFile,
  verifyGiteeAttachmentsAfterUpload
} from './lib/gitee-upload.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GITEE_API = 'https://gitee.com/api/v5';
const GITHUB_API = 'https://api.github.com';
const DEFAULT_GITEE_REPO = 'ytisoitnal/lanstock';
const DEFAULT_GITHUB_REPO = 'lantiosity/LanStock';
const MAX_GITEE_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MIRROR_MARKER = '<!-- lanstock-gitee-mirror -->';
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    throw new Error(`Gitee API 请求失败（${describeUploadError(error)}）`, { cause: error });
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

function isGiteeHost(hostname) {
  return hostname === 'gitee.com' || hostname.endsWith('.gitee.com');
}

/** 生成 Gitee 现有附件的下载候选地址；仅对 gitee.com 域名附带鉴权头，令牌不会进入 URL。 */
function giteeAttachmentDownloadCandidates(args, releaseId, attachment) {
  const candidates = [];
  const seen = new Set();
  const add = (rawUrl, allowAuthorization) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return;
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return;
    }
    if (parsed.protocol !== 'https:' || seen.has(parsed.href)) return;
    seen.add(parsed.href);
    candidates.push({ url: parsed.href, authorized: allowAuthorization && isGiteeHost(parsed.hostname) });
  };
  if (attachment && attachment.id !== undefined && attachment.id !== null && String(attachment.id) !== '') {
    add(
      `${GITEE_API}/repos/${args.giteeRepo}/releases/${encodeURIComponent(String(releaseId))}/attach_files/${encodeURIComponent(
        String(attachment.id)
      )}/download`,
      true
    );
  }
  if (attachment && typeof attachment.browser_download_url === 'string') {
    add(attachment.browser_download_url, true);
  }
  return candidates;
}

/** 流式下载 Gitee 现有附件并计算 SHA-256（不落盘），用于同名同大小时的内容核对。 */
async function hashGiteeAttachment(args, token, releaseId, attachment) {
  const candidates = giteeAttachmentDownloadCandidates(args, releaseId, attachment);
  if (candidates.length === 0) throw new Error(`Gitee 未返回 ${attachment?.name ?? '附件'} 的可下载地址`);
  let lastError = null;
  for (const candidate of candidates) {
    const headers = {
      Accept: 'application/octet-stream',
      'User-Agent': 'LanStock-Gitee-Release-Sync',
      'Accept-Encoding': 'identity'
    };
    if (candidate.authorized && token) headers.Authorization = `Bearer ${token}`;
    try {
      return await hashRemoteContent({
        url: candidate.url,
        headers,
        maxBytes: MAX_GITEE_ATTACHMENT_BYTES,
        totalTimeoutMs: DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS,
        idleTimeoutMs: DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
        label: '下载 Gitee 附件'
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`无法下载 Gitee 附件 ${attachment?.name ?? ''} 进行校验：${describeUploadError(lastError)}`);
}

async function deleteGiteeAttachment(args, token, releaseId, attachment) {
  if (!attachment || attachment.id === undefined || attachment.id === null || String(attachment.id) === '') {
    throw new Error(`Gitee 附件 ${attachment?.name ?? ''} 缺少附件 ID，无法删除`);
  }
  await giteeJson(
    `${GITEE_API}/repos/${args.giteeRepo}/releases/${encodeURIComponent(String(releaseId))}/attach_files/${encodeURIComponent(
      String(attachment.id)
    )}`,
    token,
    { method: 'DELETE' }
  );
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

async function uploadAttachmentWithRecovery(args, token, release, asset, localPath, downloadHash) {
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

      // 上传可能已经在服务端完成但响应丢失；先等待片刻并查询远端，且必须重新核对内容，
      // 不能仅凭同名或大小就当作已上传成功。
      console.log(`  … 等待 Gitee 处理并检查 ${asset.name} 是否已实际到达…`);
      await sleep(SETTLE_CHECK_DELAY_MS);
      let remoteAttachments = null;
      try {
        remoteAttachments = await listGiteeAttachments(args, token, release.id);
      } catch (checkError) {
        console.warn(`  ! 无法确认远端附件状态：${describeUploadError(checkError)}`);
      }
      if (Array.isArray(remoteAttachments)) {
        const sameName = remoteAttachments.filter((attachment) => attachment && attachment.name === asset.name);
        if (sameName.length > 0) {
          const verdicts = [];
          for (const attachment of sameName) {
            verdicts.push(
              await evaluateGiteeAttachment(
                attachment,
                { name: asset.name, size: asset.size, sha256: asset.sha256 },
                { downloadHash }
              )
            );
          }
          const verifiedCount = verdicts.filter((verdict) => verdict.action === 'skip').length;
          if (verifiedCount === 1 && sameName.length === 1) {
            console.log(
              `  + 已在 Gitee 检测到 ${asset.name}（${formatMB(asset.size)}，${verdicts[0].reason}），按已上传处理`
            );
            return;
          }
          const detail = sameName
            .map((attachment, index) => `id=${attachment.id ?? '?'}：${verdicts[index].reason}`)
            .join('；');
          throw new Error(
            `上传 ${asset.name} 后 Gitee 远端状态异常（同名附件 ${sameName.length} 个；${detail}），未自动重复上传，请清理后重试`,
            { cause: error }
          );
        }
      }

      if (attempt < MAX_UPLOAD_ATTEMPTS) {
        const delayMs = RETRY_BASE_DELAY_MS * attempt;
        console.log(`  … ${Math.round(delayMs / 1000)} 秒后重试 ${asset.name}`);
        await sleep(delayMs);
      }
    }
  }
  throw lastError ?? new Error(`上传 ${asset.name} 失败`);
}

function describePlanNotes(asset) {
  const notes = [];
  if (!asset.sha256) notes.push('缺少可信的 SHA-256 摘要，实际同步会失败');
  else if (asset.digestSource === 'github-digest') notes.push('摘要来自 GitHub API');
  else if (asset.digestSource === 'github-sha256sums') notes.push('摘要来自 GitHub 官方 SHA256SUMS.txt');
  else if (asset.digestSource === 'local-metadata-anchor') notes.push('本地元数据校验基准文件');
  else notes.push('摘要来自本地 SHA256SUMS.txt / manifest.json');
  if (asset.localStatus === 'size-mismatch') notes.push('本地同名旧文件大小不符，将从 GitHub 重新下载并校验');
  else if (asset.localPath) notes.push('本地候选文件将在上传前校验 SHA-256');
  else if (asset.url) notes.push('本地缺失，实际同步时将从 GitHub 下载并校验');
  else notes.push('本地缺失且没有 GitHub 下载地址');
  return notes.join('；');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // dry-run 只读取公开元数据并输出计划，不要求本机已登录 Gitee。
  const token = args.dryRun ? '' : resolveGiteeToken();
  const releaseDir = args.releaseDir;
  const { files: localFiles, legacyCacheDirs } = await collectReleaseFiles(releaseDir);
  if (legacyCacheDirs.length > 0) {
    const relative = legacyCacheDirs
      .map((dir) => path.relative(releaseDir, dir).split(path.sep).join('/') || 'gitee-assets')
      .join('、');
    console.warn(
      `提示：检测到旧的 Gitee 下载缓存目录（${relative}），已忽略；本脚本不再向发布目录写入缓存，建议手动清理。`
    );
  }
  const githubRelease = await fetchGitHubRelease(args);
  if (!githubRelease) {
    console.warn('未能从 GitHub 读取发行版元数据，将以本地 manifest.json / SHA256SUMS.txt 作为校验基准。');
  }
  const plan = await buildAssetPlan({
    githubRelease,
    localFiles,
    releaseDir,
    tag: args.tag,
    fetchImpl: fetch,
    log: console
  });
  if (plan.length === 0) {
    throw new Error('未在本地发布目录或 GitHub 发行版中找到可同步的发布资产');
  }
  const baseBody =
    (githubRelease && typeof githubRelease.body === 'string' && githubRelease.body) ||
    (fs.existsSync(path.join(releaseDir, 'README.md')) ? await fsp.readFile(path.join(releaseDir, 'README.md'), 'utf8') : '');
  const skipReasons = new Map();
  for (const asset of plan) {
    if (asset.size > MAX_GITEE_ATTACHMENT_BYTES) skipReasons.set(asset, '超过 Gitee 100 MB 单附件限制');
    else if (!(asset.size > 0)) skipReasons.set(asset, '预期大小未知，无法安全上传');
  }
  const skippedAssets = plan.filter((asset) => skipReasons.has(asset));
  const uploadable = plan.filter((asset) => !skipReasons.has(asset));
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
    if (skipReasons.has(asset)) {
      console.log(
        `  - 跳过 ${asset.name}（${asset.size > 0 ? formatMB(asset.size) : '大小未知'}，${skipReasons.get(asset)}）`
      );
    } else {
      console.log(`  + 上传 ${asset.name}（${formatMB(asset.size)}；${describePlanNotes(asset)}）`);
    }
  }
  if (args.dryRun) {
    console.log('dry-run：未创建 / 修改 Gitee 发行版，也未上传附件。');
    return;
  }

  // 存在缺少可信校验值的资产时，在修改任何 Gitee 状态之前中止，避免创建出缺少附件的发行版。
  const unverifiable = uploadable.filter(
    (asset) => !/^[0-9a-f]{64}$/.test(asset.sha256) || !(asset.size > 0)
  );
  if (unverifiable.length > 0) {
    throw new Error(
      `以下发布资产缺少可信的校验值，已中止同步且未修改 Gitee 发行版：${unverifiable
        .map((asset) => `${asset.name}（${asset.problem || '缺少 SHA-256 摘要或大小'}）`)
        .join('、')}`
    );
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

  const logger = { info: (message) => console.log(message), warn: (message) => console.warn(message) };
  const attachments = await listGiteeAttachments(args, token, release.id);
  // 下载校验用的缓存只写入操作系统临时目录，并在结束时清理，不污染 release/<version>/。
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanstock-gitee-sync-'));
  let uploadedCount = 0;
  let skippedExistingCount = 0;
  const failures = [];
  try {
    const concurrency = resolveUploadConcurrency();
    if (uploadable.length > 0) {
      console.log(`待处理 ${uploadable.length} 个附件，并发数 ${Math.min(concurrency, uploadable.length)}。`);
    }
    const downloadHash = (attachment) => hashGiteeAttachment(args, token, release.id, attachment);
    await runWithConcurrency(uploadable, concurrency, async (asset) => {
      try {
        const result = await syncGiteeAsset({
          asset,
          attachments,
          downloadHash,
          deleteAttachment: (attachment) => deleteGiteeAttachment(args, token, release.id, attachment),
          resolveSource: (planned) =>
            resolveVerifiedAssetSource(planned, { downloadDir: tempDir, fetchImpl: fetch, log: logger }),
          upload: (planned, localPath) =>
            uploadAttachmentWithRecovery(args, token, release, planned, localPath, downloadHash),
          log: logger
        });
        if (result.status === 'uploaded') {
          uploadedCount += 1;
          console.log(`  + 已上传 ${asset.name}（${formatMB(asset.size)}）`);
        } else {
          skippedExistingCount += 1;
        }
      } catch (error) {
        failures.push({ asset, error });
        console.error(`  ! 处理失败 ${asset.name}：${describeUploadError(error)}`);
      }
    });
    if (failures.length > 0) {
      failures.sort((a, b) => a.asset.name.localeCompare(b.asset.name));
      throw new Error(
        `仍有 ${failures.length} 个附件未能同步：${failures
          .map(({ asset, error }) => `${asset.name}（${describeUploadError(error)}）`)
          .join('；')}`
      );
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }

  const finalAttachments = await listGiteeAttachments(args, token, release.id);
  const problems = await verifyGiteeAttachmentsAfterUpload({
    assets: uploadable,
    attachments: finalAttachments,
    downloadHash: (attachment) => hashGiteeAttachment(args, token, release.id, attachment),
    log: logger
  });
  if (problems.length > 0) throw new Error(`上传后核对失败：${problems.join('；')}`);
  console.log(
    `同步完成：新上传 ${uploadedCount} 个附件，复用已有 ${skippedExistingCount} 个，跳过 ${skippedAssets.length} 个大体积资产。`
  );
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
