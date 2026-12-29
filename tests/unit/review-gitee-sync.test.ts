import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAssetPlan,
  collectReleaseFiles,
  downloadVerifiedFile,
  evaluateGiteeAttachment,
  fetchGithubTextAsset,
  hashRemoteContent,
  normalizeSha256,
  parseSha256Sums,
  resolveVerifiedAssetSource,
  syncGiteeAsset,
  verifyGiteeAttachmentsAfterUpload,
  type AssetPlanEntry,
  type FetchLike,
  type GiteeAttachmentLike,
  type LoggerLike
} from '../../scripts/lib/gitee-upload.mjs';

const tempDirs: string[] = [];
const silentLog: LoggerLike = { info: () => {}, warn: () => {} };

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lanstock-review-gitee-'));
  tempDirs.push(dir);
  return dir;
}

async function writeFile(dir: string, relative: string, content: Buffer | string): Promise<string> {
  const filePath = path.join(dir, ...relative.split('/'));
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  return filePath;
}

function sha256(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function streamResponse(chunks: Buffer[], init: ResponseInit = {}): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      }
    }),
    { status: 200, ...init }
  );
}

function githubAssetUrl(name: string, tag = 'v0.3.0'): string {
  return `https://github.com/lantiosity/LanStock/releases/download/${tag}/${name}`;
}

function makeEntry(overrides: Partial<AssetPlanEntry> = {}): AssetPlanEntry {
  return {
    name: 'LanStock-0.3.0-android-universal.apk',
    size: 0,
    sha256: '',
    digestSource: 'github-digest',
    url: '',
    localPath: '',
    localSize: 0,
    localStatus: 'missing',
    trusted: true,
    problem: '',
    ...overrides
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('buildAssetPlan：GitHub 元数据是唯一权威预期值', () => {
  it('本地同名旧文件的 stat 不会覆盖 GitHub API 的 size 与 digest', async () => {
    const dir = await makeTempDir();
    const name = 'LanStock-0.3.0-linux-x64.tar.xz';
    const stale = Buffer.from('stale-local-build');
    const localPath = await writeFile(dir, `desktop/${name}`, stale);
    const plan = await buildAssetPlan({
      githubRelease: {
        assets: [
          {
            name,
            size: 4096,
            digest: `sha256:${'a'.repeat(64)}`,
            browser_download_url: githubAssetUrl(name)
          },
          {
            name: 'SHA256SUMS.txt',
            size: 128,
            digest: `sha256:${'b'.repeat(64)}`,
            browser_download_url: githubAssetUrl('SHA256SUMS.txt')
          }
        ]
      },
      localFiles: new Map([[name, localPath]]),
      tag: 'v0.3.0',
      log: silentLog
    });
    const entry = plan.find((item) => item.name === name)!;
    expect(entry.size).toBe(4096);
    expect(entry.sha256).toBe('a'.repeat(64));
    expect(entry.digestSource).toBe('github-digest');
    expect(entry.localPath).toBe(localPath);
    expect(entry.localSize).toBe(stale.length);
    expect(entry.localStatus).toBe('size-mismatch');
    expect(entry.trusted).toBe(true);
    expect(plan.map((item) => item.name)).toEqual(['SHA256SUMS.txt', name]);
  });

  it('GitHub 资产缺少 digest 时只从 GitHub 官方 SHA256SUMS.txt 补全，不读取本地同名文件', async () => {
    const dir = await makeTempDir();
    const name = 'LanStock-0.3.0-linux-x64.tar.xz';
    const content = Buffer.from('github-asset-content');
    const sumsContent = Buffer.from(`${sha256(content)}  desktop/${name}\n`);
    await writeFile(dir, 'SHA256SUMS.txt', `${'0'.repeat(64)}  desktop/${name}\n`);
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe(githubAssetUrl('SHA256SUMS.txt'));
      return new Response(sumsContent, { status: 200 });
    });
    const plan = await buildAssetPlan({
      githubRelease: {
        assets: [
          { name, size: content.length, digest: null, browser_download_url: githubAssetUrl(name) },
          {
            name: 'SHA256SUMS.txt',
            size: sumsContent.length,
            digest: `sha256:${sha256(sumsContent)}`,
            browser_download_url: githubAssetUrl('SHA256SUMS.txt')
          }
        ]
      },
      localFiles: new Map([
        [name, path.join(dir, 'not-downloaded-yet', name)],
        ['SHA256SUMS.txt', path.join(dir, 'SHA256SUMS.txt')]
      ]),
      releaseDir: dir,
      tag: 'v0.3.0',
      fetchImpl: fetchImpl as unknown as FetchLike,
      log: silentLog
    });
    const entry = plan.find((item) => item.name === name)!;
    expect(entry.sha256).toBe(sha256(content));
    expect(entry.digestSource).toBe('github-sha256sums');
    expect(entry.trusted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('本地来源校验与 GitHub 下载校验', () => {
  it('本地同名旧文件 SHA-256 不匹配时不用于上传，改为下载校验 GitHub 资产后上传新内容', async () => {
    const dir = await makeTempDir();
    const downloadDir = await makeTempDir();
    const name = 'LanStock-0.3.0-linux-x64.tar.xz';
    const stale = Buffer.from('stale-old-package-000');
    const fresh = Buffer.from('fresh-new-package-111');
    expect(stale.length).toBe(fresh.length);
    const localPath = await writeFile(dir, `desktop/${name}`, stale);
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe(githubAssetUrl(name));
      return streamResponse([fresh.subarray(0, 7), fresh.subarray(7)]);
    });
    const upload = vi.fn(async (_asset: AssetPlanEntry, filePath: string) => {
      expect(await fs.readFile(filePath, 'utf8')).toBe(fresh.toString('utf8'));
    });
    const [asset] = await buildAssetPlan({
      githubRelease: {
        assets: [
          { name, size: fresh.length, digest: `sha256:${sha256(fresh)}`, browser_download_url: githubAssetUrl(name) }
        ]
      },
      localFiles: new Map([[name, localPath]]),
      tag: 'v0.3.0',
      log: silentLog
    });
    const result = await syncGiteeAsset({
      asset,
      attachments: [],
      resolveSource: (planned) =>
        resolveVerifiedAssetSource(planned, {
          downloadDir,
          fetchImpl: fetchImpl as unknown as FetchLike,
          log: silentLog
        }),
      upload,
      log: silentLog
    });
    expect(result.status).toBe('uploaded');
    expect(result.status === 'uploaded' && result.source.origin).toBe('github');
    expect(upload).toHaveBeenCalledTimes(1);
    // 本地旧文件保持原样（未被下载内容覆盖，也未被上传）
    expect(await fs.readFile(localPath, 'utf8')).toBe(stale.toString('utf8'));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('GitHub 下载必须同时通过大小与 SHA-256 校验，失败时不保留临时文件', async () => {
    const dir = await makeTempDir();
    const name = 'LanStock-0.3.0-linux-x64.tar.xz';
    const url = githubAssetUrl(name);
    const expected = Buffer.from('expected-content');

    const wrongSize = vi.fn(async () => new Response('short', { status: 200 }));
    await expect(
      downloadVerifiedFile({
        url,
        filePath: path.join(dir, name),
        expectedSize: expected.length,
        expectedSha256: sha256(expected),
        fetchImpl: wrongSize as unknown as FetchLike
      })
    ).rejects.toThrow(/大小不一致/);
    expect(await fs.readdir(dir)).toEqual([]);

    const tampered = Buffer.from('tampered-content');
    expect(tampered.length).toBe(expected.length);
    const wrongHash = vi.fn(async () => new Response(tampered, { status: 200 }));
    await expect(
      downloadVerifiedFile({
        url,
        filePath: path.join(dir, name),
        expectedSize: expected.length,
        expectedSha256: sha256(expected),
        fetchImpl: wrongHash as unknown as FetchLike
      })
    ).rejects.toThrow(/SHA-256 与预期不一致/);
    expect(await fs.readdir(dir)).toEqual([]);

    const okFetch = vi.fn(async () => streamResponse([expected.subarray(0, 4), expected.subarray(4)]));
    const result = await downloadVerifiedFile({
      url,
      filePath: path.join(dir, name),
      expectedSize: expected.length,
      expectedSha256: sha256(expected),
      fetchImpl: okFetch as unknown as FetchLike
    });
    expect(result).toEqual({ size: expected.length, sha256: sha256(expected) });
    expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(expected.toString('utf8'));
  });

  it('缺少可信摘要、本地旧文件无法替换或 GitHub 下载失败时报错', async () => {
    const dir = await makeTempDir();
    const downloadDir = await makeTempDir();
    const name = 'asset.bin';

    const untrusted = makeEntry({ name, size: 10, sha256: '' });
    await expect(
      resolveVerifiedAssetSource(untrusted, { downloadDir, log: silentLog })
    ).rejects.toThrow(/缺少可信的 SHA-256/);
    const uploadForUntrusted = vi.fn(async () => {});
    await expect(
      syncGiteeAsset({
        asset: untrusted,
        attachments: [],
        resolveSource: async () => ({ path: path.join(dir, name), origin: 'local' as const, size: 10, sha256: '' }),
        upload: uploadForUntrusted,
        log: silentLog
      })
    ).rejects.toThrow(/缺少可信的 SHA-256/);
    expect(uploadForUntrusted).not.toHaveBeenCalled();

    const staleLocalPath = await writeFile(dir, name, '0123456789');
    const staleEntry = makeEntry({ name, size: 10, sha256: sha256('another-10'), localPath: staleLocalPath });
    await expect(
      resolveVerifiedAssetSource(staleEntry, { downloadDir, log: silentLog })
    ).rejects.toThrow(/无法获得可信的发布文件/);
    expect(await fs.readFile(staleLocalPath, 'utf8')).toBe('0123456789');

    const failingFetch = vi.fn(async () => new Response('nope', { status: 503 }));
    const downloadable = makeEntry({
      name,
      size: 10,
      sha256: sha256('0123456789'),
      url: githubAssetUrl(name)
    });
    await expect(
      resolveVerifiedAssetSource(downloadable, {
        downloadDir,
        fetchImpl: failingFetch as unknown as FetchLike,
        log: silentLog
      })
    ).rejects.toThrow(/HTTP 503/);
    expect(await fs.readdir(downloadDir)).toEqual([]);
  });
});

describe('GitHub API 不可用时的本地校验回退', () => {
  it('按本地 SHA256SUMS.txt 校验并接受一致的资产，元数据文件作为本地校验基准', async () => {
    const dir = await makeTempDir();
    const name = 'LanStock-0.3.0-android-universal.apk';
    const content = Buffer.from('apk-content');
    const filePath = await writeFile(dir, `android/${name}`, content);
    await writeFile(dir, 'SHA256SUMS.txt', `${sha256(content)}  android/${name}\n`);
    const { files } = await collectReleaseFiles(dir);
    const plan = await buildAssetPlan({
      githubRelease: null,
      localFiles: files,
      releaseDir: dir,
      tag: 'v0.3.0',
      log: silentLog
    });
    const entry = plan.find((item) => item.name === name)!;
    expect(entry.size).toBe(content.length);
    expect(entry.sha256).toBe(sha256(content));
    expect(entry.digestSource).toBe('local-sha256sums');
    expect(entry.localStatus).toBe('candidate');
    expect(entry.trusted).toBe(true);
    const metadata = plan.find((item) => item.name === 'SHA256SUMS.txt')!;
    expect(metadata.digestSource).toBe('local-metadata-anchor');
    expect(metadata.sha256).toBe(sha256(await fs.readFile(path.join(dir, 'SHA256SUMS.txt'))));
    expect(plan.map((item) => item.name)).toEqual(['SHA256SUMS.txt', name]);

    const resolved = await resolveVerifiedAssetSource(entry, { downloadDir: await makeTempDir(), log: silentLog });
    expect(resolved.origin).toBe('local');
    expect(resolved.path).toBe(filePath);
  });

  it('结合 manifest.json 的预期大小与 SHA-256；冲突、未登记或缺少元数据时明确报错', async () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const content = Buffer.from('apk-content');
    const sums = `${sha256(content)}  android/${name}\n`;

    const dir = await makeTempDir();
    await writeFile(dir, `android/${name}`, content);
    await writeFile(dir, 'SHA256SUMS.txt', sums);
    await writeFile(
      dir,
      'manifest.json',
      JSON.stringify({
        product: 'LanStock',
        version: '0.3.0',
        artifacts: [{ file: `android/${name}`, size: content.length, sha256: sha256(content) }]
      })
    );
    const { files } = await collectReleaseFiles(dir);
    const plan = await buildAssetPlan({
      githubRelease: null,
      localFiles: files,
      releaseDir: dir,
      tag: 'v0.3.0',
      log: silentLog
    });
    const entry = plan.find((item) => item.name === name)!;
    expect(entry.size).toBe(content.length);
    expect(entry.digestSource).toBe('local-manifest+sums');
    expect(plan.find((item) => item.name === 'manifest.json')!.digestSource).toBe('local-metadata-anchor');

    const conflictDir = await makeTempDir();
    await writeFile(conflictDir, `android/${name}`, content);
    await writeFile(conflictDir, 'SHA256SUMS.txt', sums);
    await writeFile(
      conflictDir,
      'manifest.json',
      JSON.stringify({
        product: 'LanStock',
        version: '0.3.0',
        artifacts: [{ file: `android/${name}`, size: content.length, sha256: 'f'.repeat(64) }]
      })
    );
    const conflictFiles = (await collectReleaseFiles(conflictDir)).files;
    await expect(
      buildAssetPlan({
        githubRelease: null,
        localFiles: conflictFiles,
        releaseDir: conflictDir,
        tag: 'v0.3.0',
        log: silentLog
      })
    ).rejects.toThrow(/缺少可信的 SHA-256 校验值/);

    const unknownDir = await makeTempDir();
    await writeFile(unknownDir, `android/${name}`, content);
    await writeFile(unknownDir, 'SHA256SUMS.txt', '');
    const unknownFiles = (await collectReleaseFiles(unknownDir)).files;
    await expect(
      buildAssetPlan({
        githubRelease: null,
        localFiles: unknownFiles,
        releaseDir: unknownDir,
        tag: 'v0.3.0',
        log: silentLog
      })
    ).rejects.toThrow(/缺少可信的 SHA-256 校验值/);

    const bareDir = await makeTempDir();
    await writeFile(bareDir, `android/${name}`, content);
    const bareFiles = (await collectReleaseFiles(bareDir)).files;
    await expect(
      buildAssetPlan({
        githubRelease: null,
        localFiles: bareFiles,
        releaseDir: bareDir,
        tag: 'v0.3.0',
        log: silentLog
      })
    ).rejects.toThrow(/缺少可用的 SHA256SUMS.txt \/ manifest.json/);
  });

  it('本地回退模式下 SHA-256 不一致的旧文件拒绝上传并报错（没有 GitHub 可替换）', async () => {
    const dir = await makeTempDir();
    const name = 'LanStock-0.3.0-android-universal.apk';
    const oldContent = Buffer.from('old-apk');
    const freshContent = Buffer.from('new-apk');
    expect(oldContent.length).toBe(freshContent.length);
    await writeFile(dir, `android/${name}`, oldContent);
    await writeFile(dir, 'SHA256SUMS.txt', `${sha256(freshContent)}  android/${name}\n`);
    const { files } = await collectReleaseFiles(dir);
    const plan = await buildAssetPlan({
      githubRelease: null,
      localFiles: files,
      releaseDir: dir,
      tag: 'v0.3.0',
      log: silentLog
    });
    const entry = plan.find((item) => item.name === name)!;
    expect(entry.sha256).toBe(sha256(freshContent));
    const upload = vi.fn(async () => {});
    await expect(
      syncGiteeAsset({
        asset: entry,
        attachments: [],
        resolveSource: async (planned) =>
          resolveVerifiedAssetSource(planned, { downloadDir: await makeTempDir(), log: silentLog }),
        upload,
        log: silentLog
      })
    ).rejects.toThrow(/无法获得可信的发布文件/);
    expect(upload).not.toHaveBeenCalled();
  });

  it('collectReleaseFiles 忽略旧 gitee-assets 缓存目录，避免缓存中的旧包被当作本地来源', async () => {
    const dir = await makeTempDir();
    const name = 'LanStock-0.3.0-linux-x64.tar.xz';
    const freshPath = await writeFile(dir, `desktop/${name}`, 'fresh');
    await writeFile(dir, `gitee-assets/${name}`, 'stale-cache');
    await writeFile(dir, `desktop/gitee-assets/${name}`, 'nested-stale-cache');
    const result = await collectReleaseFiles(dir);
    expect(result.files.get(name)).toBe(freshPath);
    expect(result.files.size).toBe(1);
    expect(new Set(result.legacyCacheDirs)).toEqual(
      new Set([path.join(dir, 'desktop', 'gitee-assets'), path.join(dir, 'gitee-assets')])
    );
  });
});

describe('Gitee 既有同名附件核对', () => {
  const name = 'LanStock-0.3.0-android-universal.apk';
  const good = Buffer.from('good');
  const evil = Buffer.from('evil');
  const expected = { name, size: good.length, sha256: sha256(good) };

  it('大小不同时直接替换，不触发下载', async () => {
    const downloadHash = vi.fn(async () => ({ size: good.length, sha256: sha256(good) }));
    const verdict = await evaluateGiteeAttachment({ id: 1, name, size: 5 }, expected, { downloadHash });
    expect(verdict.action).toBe('replace');
    expect(verdict.verification).toBe('size');
    expect(downloadHash).not.toHaveBeenCalled();
  });

  it('Gitee 返回摘要字段时优先按摘要判断', async () => {
    const downloadHash = vi.fn(async () => ({ size: good.length, sha256: sha256(evil) }));
    const same = await evaluateGiteeAttachment(
      { id: 1, name, size: good.length, digest: `sha256:${sha256(good)}` },
      expected,
      { downloadHash }
    );
    expect(same.action).toBe('skip');
    expect(same.verification).toBe('digest');
    const diff = await evaluateGiteeAttachment(
      { id: 1, name, size: good.length, sha256: sha256(evil) },
      expected,
      { downloadHash }
    );
    expect(diff.action).toBe('replace');
    expect(diff.verification).toBe('digest');
    expect(downloadHash).not.toHaveBeenCalled();
  });

  it('同名同大小但摘要未知时下载流式校验：哈希不同替换，相同才跳过', async () => {
    const attachment = { id: 1, name, size: good.length };
    const diff = await evaluateGiteeAttachment(attachment, expected, {
      downloadHash: async () => ({ size: good.length, sha256: sha256(evil) })
    });
    expect(diff.action).toBe('replace');
    expect(diff.verification).toBe('sha256');
    const same = await evaluateGiteeAttachment(attachment, expected, {
      downloadHash: async () => ({ size: good.length, sha256: sha256(good) })
    });
    expect(same.action).toBe('skip');
    expect(same.verification).toBe('sha256');
  });

  it('size 为 0 时不能仅凭名称认定已同步，必须下载校验', async () => {
    const downloadHash = vi.fn(async () => ({ size: good.length, sha256: sha256(good) }));
    const verdict = await evaluateGiteeAttachment({ id: 1, name, size: 0 }, expected, { downloadHash });
    expect(verdict.action).toBe('skip');
    expect(downloadHash).toHaveBeenCalledTimes(1);
  });

  it('下载核对失败或缺少可信摘要时给出替换/报错', async () => {
    const failed = await evaluateGiteeAttachment({ id: 1, name, size: good.length }, expected, {
      downloadHash: async () => {
        throw new Error('HTTP 403');
      }
    });
    expect(failed.action).toBe('replace');
    expect(failed.reason).toMatch(/无法下载核对/);
    const noDownloader = await evaluateGiteeAttachment({ id: 1, name, size: good.length }, expected);
    expect(noDownloader.action).toBe('replace');
    await expect(
      evaluateGiteeAttachment(
        { id: 1, name, size: good.length },
        { name, size: good.length, sha256: '' },
        { downloadHash: async () => ({ size: good.length, sha256: sha256(good) }) }
      )
    ).rejects.toThrow(/缺少可信的 SHA-256/);
  });

  it('同名同大小但哈希不同：删除旧附件后重新上传本地已校验文件', async () => {
    const dir = await makeTempDir();
    const localPath = await writeFile(dir, `android/${name}`, good);
    const asset = makeEntry({ name, size: good.length, sha256: sha256(good), localPath, localStatus: 'candidate' });
    const events: string[] = [];
    const downloadHash = vi.fn(async () => {
      events.push('downloadHash');
      return { size: evil.length, sha256: sha256(evil) };
    });
    const deleteAttachment = vi.fn(async (attachment: GiteeAttachmentLike) => {
      events.push(`delete:${String(attachment.id)}`);
    });
    const upload = vi.fn(async (_asset: AssetPlanEntry, filePath: string) => {
      events.push(`upload:${path.basename(filePath)}`);
      expect(await fs.readFile(filePath, 'utf8')).toBe(good.toString('utf8'));
    });
    const result = await syncGiteeAsset({
      asset,
      attachments: [{ id: 11, name, size: good.length }],
      downloadHash,
      deleteAttachment,
      upload,
      resolveSource: async (planned) => ({ path: localPath, origin: 'local', size: planned.size, sha256: planned.sha256 }),
      log: silentLog
    });
    expect(result.status).toBe('uploaded');
    expect(events).toEqual(['downloadHash', 'delete:11', `upload:${name}`]);
    expect(downloadHash).toHaveBeenCalledTimes(1);
    expect(deleteAttachment).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('同名同大小且哈希一致：跳过上传，不删除也不解析本地来源', async () => {
    const dir = await makeTempDir();
    const localPath = await writeFile(dir, `android/${name}`, good);
    const asset = makeEntry({ name, size: good.length, sha256: sha256(good), localPath, localStatus: 'candidate' });
    const downloadHash = vi.fn(async () => ({ size: good.length, sha256: sha256(good) }));
    const deleteAttachment = vi.fn(async () => {});
    const upload = vi.fn(async () => {});
    const resolveSource = vi.fn(async () => ({
      path: localPath,
      origin: 'local' as const,
      size: good.length,
      sha256: sha256(good)
    }));
    const result = await syncGiteeAsset({
      asset,
      attachments: [{ id: 21, name, size: good.length }],
      downloadHash,
      deleteAttachment,
      upload,
      resolveSource,
      log: silentLog
    });
    expect(result.status).toBe('skipped');
    expect(downloadHash).toHaveBeenCalledTimes(1);
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(resolveSource).not.toHaveBeenCalled();
  });

  it('下载核对 Gitee 现有附件失败时，回退为删除旧附件并重新上传', async () => {
    const dir = await makeTempDir();
    const localPath = await writeFile(dir, `android/${name}`, good);
    const asset = makeEntry({ name, size: good.length, sha256: sha256(good), localPath, localStatus: 'candidate' });
    const downloadHash = vi.fn(async () => {
      throw new Error('下载 Gitee 附件失败（HTTP 403）');
    });
    const deleteAttachment = vi.fn(async () => {});
    const upload = vi.fn(async () => {});
    const result = await syncGiteeAsset({
      asset,
      attachments: [{ id: 51, name, size: good.length }],
      downloadHash,
      deleteAttachment,
      upload,
      resolveSource: async (planned) => ({ path: localPath, origin: 'local', size: planned.size, sha256: planned.sha256 }),
      log: silentLog
    });
    expect(result.status).toBe('uploaded');
    expect(downloadHash).toHaveBeenCalledTimes(1);
    expect(deleteAttachment).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('重复同名附件中保留已校验的一份，删除旧的/重复的', async () => {
    const dir = await makeTempDir();
    const localPath = await writeFile(dir, `android/${name}`, good);
    const asset = makeEntry({ name, size: good.length, sha256: sha256(good), localPath, localStatus: 'candidate' });
    const downloadHash = vi.fn(async (attachment: GiteeAttachmentLike) => ({
      size: good.length,
      sha256: attachment.id === 31 ? sha256(good) : sha256(evil)
    }));
    const deletedIds: Array<string | number | undefined> = [];
    const deleteAttachment = vi.fn(async (attachment: GiteeAttachmentLike) => {
      deletedIds.push(attachment.id);
    });
    const upload = vi.fn(async () => {});
    const result = await syncGiteeAsset({
      asset,
      attachments: [
        { id: 31, name, size: good.length },
        { id: 32, name, size: good.length }
      ],
      downloadHash,
      deleteAttachment,
      upload,
      resolveSource: async () => {
        throw new Error('不应解析本地来源');
      },
      log: silentLog
    });
    expect(result.status).toBe('skipped');
    expect(deleteAttachment).toHaveBeenCalledTimes(1);
    expect(deletedIds).toEqual([32]);
    expect(upload).not.toHaveBeenCalled();
  });

  it('上传前复核 SHA-256：解析后文件被改动时不调用上传', async () => {
    const dir = await makeTempDir();
    const localPath = await writeFile(dir, `android/${name}`, good);
    const asset = makeEntry({ name, size: good.length, sha256: sha256(good), localPath, localStatus: 'candidate' });
    const upload = vi.fn(async () => {});
    await expect(
      syncGiteeAsset({
        asset,
        attachments: [],
        resolveSource: async () => {
          await fs.writeFile(localPath, evil);
          return { path: localPath, origin: 'local' as const, size: good.length, sha256: sha256(good) };
        },
        upload,
        log: silentLog
      })
    ).rejects.toThrow(/上传前复核/);
    expect(upload).not.toHaveBeenCalled();
  });

  it('待上传文件无法取得或校验失败时，不先删除 Gitee 旧附件', async () => {
    const dir = await makeTempDir();
    const missingLocalPath = path.join(dir, `android/${name}`);
    const asset = makeEntry({ name, size: good.length, sha256: sha256(good), localPath: missingLocalPath });
    const deleteAttachment = vi.fn(async () => {});
    const upload = vi.fn(async () => {});
    await expect(
      syncGiteeAsset({
        asset,
        attachments: [{ id: 41, name, size: good.length }],
        downloadHash: async () => ({ size: evil.length, sha256: sha256(evil) }),
        deleteAttachment,
        upload,
        resolveSource: async (planned) =>
          resolveVerifiedAssetSource(planned, { downloadDir: await makeTempDir(), log: silentLog }),
        log: silentLog
      })
    ).rejects.toThrow(/无法获得可信的发布文件/);
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('上传后复核与流式工具', () => {
  it('上传后二次核对检查缺失、重复与大小不符，全部一致才通过', async () => {
    const name = 'LanStock-0.3.0-android-universal.apk';
    const asset = makeEntry({ name, size: 3, sha256: sha256('abc'), trusted: true });

    const missing = await verifyGiteeAttachmentsAfterUpload({ assets: [asset], attachments: [], log: silentLog });
    expect(missing[0]).toContain('未在 Gitee 附件列表中找到');

    const duplicated = await verifyGiteeAttachmentsAfterUpload({
      assets: [asset],
      attachments: [
        { id: 1, name, size: 3 },
        { id: 2, name, size: 3 }
      ],
      log: silentLog
    });
    expect(duplicated[0]).toContain('2 个同名附件');

    const wrongSize = await verifyGiteeAttachmentsAfterUpload({
      assets: [asset],
      attachments: [{ id: 1, name, size: 4 }],
      log: silentLog
    });
    expect(wrongSize[0]).toContain('大小不符');

    const unknownSizeWithDownload = await verifyGiteeAttachmentsAfterUpload({
      assets: [asset],
      attachments: [{ id: 1, name, size: 0 }],
      downloadHash: async () => ({ size: 3, sha256: sha256('abc') }),
      log: silentLog
    });
    expect(unknownSizeWithDownload).toEqual([]);

    const ok = await verifyGiteeAttachmentsAfterUpload({
      assets: [asset],
      attachments: [{ id: 1, name, size: 3 }],
      log: silentLog
    });
    expect(ok).toEqual([]);
  });

  it('hashRemoteContent 流式哈希并限制过大响应；fetchGithubTextAsset 仅接受 github.com 且校验摘要', async () => {
    const content = Buffer.from('stream-me');
    const chunkedFetch = vi.fn(async () =>
      streamResponse([content.subarray(0, 3), content.subarray(3)])
    );
    const result = await hashRemoteContent({
      url: 'https://gitee.com/ytisoitnal/lanstock/releases/download/v0.3.0/asset.apk',
      headers: {},
      fetchImpl: chunkedFetch as unknown as FetchLike,
      totalTimeoutMs: 5_000,
      idleTimeoutMs: 5_000
    });
    expect(result).toEqual({ size: content.length, sha256: sha256(content) });

    const hugeFetch = vi.fn(async () => new Response('0123456789', { status: 200 }));
    await expect(
      hashRemoteContent({
        url: 'https://gitee.com/ytisoitnal/lanstock/releases/download/v0.3.0/asset.apk',
        fetchImpl: hugeFetch as unknown as FetchLike,
        maxBytes: 5,
        totalTimeoutMs: 5_000,
        idleTimeoutMs: 5_000
      })
    ).rejects.toThrow(/超过上限/);

    const sumsFetch = vi.fn(async () => new Response('abc', { status: 200 }));
    await expect(
      fetchGithubTextAsset({
        url: 'https://evil.example/SHA256SUMS.txt',
        fetchImpl: sumsFetch as unknown as FetchLike
      })
    ).rejects.toThrow(/不受信任/);
    await expect(
      fetchGithubTextAsset({
        url: githubAssetUrl('SHA256SUMS.txt'),
        expectedSize: 10,
        expectedSha256: 'a'.repeat(64),
        fetchImpl: sumsFetch as unknown as FetchLike
      })
    ).rejects.toThrow(/大小不一致/);
    await expect(
      fetchGithubTextAsset({
        url: githubAssetUrl('SHA256SUMS.txt'),
        expectedSize: 3,
        expectedSha256: 'a'.repeat(64),
        fetchImpl: sumsFetch as unknown as FetchLike
      })
    ).rejects.toThrow(/SHA-256 与预期不一致/);
  });

  it('parseSha256Sums 与 normalizeSha256 规范化并处理冲突条目', () => {
    expect(normalizeSha256(`sha256:${'A'.repeat(64)}`)).toBe('a'.repeat(64));
    expect(normalizeSha256('not-a-digest')).toBe('');
    const map = parseSha256Sums(
      [
        `${'A'.repeat(64)}  desktop/LanStock-x.tar.xz`,
        `${'b'.repeat(64)} *android/app.apk`,
        `${'c'.repeat(64)} dup.bin`,
        `${'d'.repeat(64)} dup.bin`
      ].join('\n')
    );
    expect(map.get('LanStock-x.tar.xz')).toBe('a'.repeat(64));
    expect(map.get('app.apk')).toBe('b'.repeat(64));
    expect(map.has('dup.bin')).toBe(false);
  });
});
