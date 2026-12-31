import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitFileInfo, GitPutFileResponse } from '@shared/contracts';
import type { ServerStorageConfig, SyncConfig, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { decodeSyncEnvelope, parseSyncEnvelope } from '@/lib/sync/crypto';
import { runGitSyncTask, withSyncTargetBindingLock, type GitSyncClient } from '@/lib/sync/engine';
import { runServerSync, type ServerStorageTransport } from '@/lib/storage/engine';
import { emptySyncData } from '@/lib/sync/merge';

const openDbs: LanStockDB[] = [];
let seq = 0;
function setupRepo(prefix = 'review020-sync'): InventoryRepository {
  const db = createDb(`lanstock-${prefix}-${Date.now()}-${++seq}`);
  openDbs.push(db);
  return createRepository(db, new AsyncMutex());
}
afterEach(async () => {
  vi.unstubAllGlobals();
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

function syncConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    provider: 'github',
    token: 'git-token-1',
    accountLogin: 'lan',
    accountName: 'Lan',
    accountAvatarUrl: '',
    accountHtmlUrl: '',
    owner: 'lan',
    repo: 'lanstock-sync',
    repoId: '1',
    branch: 'main',
    repoUrl: 'https://github.com/lan/lanstock-sync',
    encryption: true,
    passphrase: 'old-pass-123',
    autoSync: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSyncAt: '2026-01-01T00:00:00.000Z',
    lastStatus: 'success',
    lastMessage: '',
    lastError: '',
    lastRemoteVersion: '1',
    lastRemoteRevision: '1',
    lastSummary: '',
    ...overrides
  };
}

function teamConfig(serverUrl: string, token = 'team-token'): ServerStorageConfig {
  return {
    enabled: true,
    serverUrl,
    token,
    serverName: '团队库存服务器',
    lastSyncAt: '2027-01-01T00:00:00.000Z',
    lastStatus: 'success',
    lastError: '',
    lastRevision: 'rev-1'
  };
}

async function addItem(repo: InventoryRepository, mpn: string, qty = 1) {
  await repo.inbound(
    [{ mpn, lcscCode: `C-${mpn}`, location: 'A-01', batch: 'B1', qty, unitCost: 5 }],
    { method: 'manual', actor: '测试员', title: `入库 ${mpn}` }
  );
}

function remoteDataWithItem(item: { id: string; mpn: string; qty: number }): SyncData {
  const base = emptySyncData('2027-01-01T00:00:00.000Z');
  return {
    ...base,
    items: [
      {
        id: item.id,
        lcscCode: `C-${item.mpn}`,
        mpn: item.mpn,
        brand: '团队品牌',
        pkg: '0603',
        category: '其他',
        description: '',
        params: {},
        datasheetUrl: '',
        productUrl: '',
        imageUrl: '',
        supplier: '',
        location: 'A-01',
        batch: 'B1',
        stock: item.qty,
        minStock: 0,
        unitCost: 5,
        moq: 0,
        notes: '',
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
        deletedAt: null,
        lww: '0000000000001:000000:team-source'
      }
    ],
    movements: [
      {
        id: `mv-${item.id}`,
        operationId: `op-${item.id}`,
        itemId: item.id,
        itemLabel: item.mpn,
        itemMeta: { mpn: item.mpn, lcscCode: `C-${item.mpn}`, pkg: '0603', location: 'A-01', batch: 'B1' },
        type: 'in',
        delta: item.qty,
        unitCost: 5,
        project: '',
        createdAt: '2027-01-01T00:00:00.000Z',
        actor: '其他成员',
        note: '',
        source: 'manual'
      }
    ],
    operations: [
      {
        id: `op-${item.id}`,
        kind: 'inbound',
        method: 'manual',
        title: '团队入库',
        ref: '',
        project: '',
        actor: '其他成员',
        note: '',
        createdAt: '2027-01-01T00:00:00.000Z'
      }
    ]
  };
}

class MemoryTeamServer {
  current: { revision: string; data: SyncData } | null = null;
  version = 0;
  transport(): ServerStorageTransport {
    return {
      getSnapshot: async () =>
        this.current
          ? {
              exists: true,
              revision: this.current.revision,
              updatedAt: '2027-01-01T00:00:00.000Z',
              data: JSON.parse(JSON.stringify(this.current.data)) as SyncData
            }
          : { exists: false, revision: null, updatedAt: null, data: null },
      putSnapshot: async (baseRevision, data) => {
        if ((this.current?.revision ?? null) !== baseRevision) {
          throw Object.assign(new Error('团队库存已被其他设备更新'), { code: 'CONFLICT', status: 409 });
        }
        const revision = `rev-${++this.version}`;
        this.current = { revision, data: JSON.parse(JSON.stringify(data)) as SyncData };
        return { revision, updatedAt: '2027-01-01T00:00:00.000Z' };
      }
    };
  }
}

async function previewTeam(repo: InventoryRepository, server: MemoryTeamServer) {
  return runServerSync({
    transport: server.transport(),
    withLock: (fn) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data) => repo.applyMergedUnlocked(data),
    device: await repo.getDeviceInfo(),
    deferApply: true
  });
}

function models(data: SyncData): string[] {
  return data.items.map((item) => item.mpn).sort();
}

/* ------------------------------ G01 ------------------------------ */

describe('G01 首次团队连接先在内存暂存，提交前不污染共享本地库', () => {
  it('团队 A 预览上传独有物料期间，Git/另一目标读到的本地数据不包含 TEAM-A', async () => {
    const db = createDb(`lanstock-review-team-isolation-${Date.now()}-${++seq}`);
    openDbs.push(db);
    const repoA = createRepository(db, new AsyncMutex());
    const repoB = createRepository(db, new AsyncMutex());
    await repoA.init();
    await addItem(repoA, 'LOCAL-ONLY', 2);
    const serverA = new MemoryTeamServer();
    serverA.current = { revision: 'rev-0', data: remoteDataWithItem({ id: 'team-a-item', mpn: 'TEAM-A-ONLY', qty: 5 }) };
    serverA.version = 0;

    const preview = await previewTeam(repoA, serverA);
    expect(models(preview.merged)).toEqual(['LOCAL-ONLY', 'TEAM-A-ONLY']);
    expect(models(serverA.current!.data)).toEqual(['LOCAL-ONLY', 'TEAM-A-ONLY']);
    // 提交前共享本地库必须保持原状；并发的 Git/团队 B 无法读走团队 A 的库存。
    expect(models(await repoB.loadSyncData())).toEqual(['LOCAL-ONLY']);

    const saved = teamConfig('https://team-a.example.com', 'token-a');
    await withSyncTargetBindingLock(async () => {
      const [git, team] = await Promise.all([repoA.getSyncConfig(), repoA.getServerStorageConfig()]);
      expect(git).toBeNull();
      expect(team).toBeNull();
      await repoA.runExclusive(() => repoA.applyMergedUnlocked(preview.merged, saved));
    });
    expect(await repoB.getServerStorageConfig()).toMatchObject({ enabled: true, serverUrl: saved.serverUrl });
    expect(models(await repoB.loadSyncData())).toEqual(['LOCAL-ONLY', 'TEAM-A-ONLY']);
  });

  it('并发预览团队 A/B：先提交 A 生效后 B 拒绝提交，B 服务器从未收到 A 的库存', async () => {
    const db = createDb(`lanstock-review-team-race-${Date.now()}-${++seq}`);
    openDbs.push(db);
    const repoA = createRepository(db, new AsyncMutex());
    const repoB = createRepository(db, new AsyncMutex());
    await repoA.init();
    await addItem(repoA, 'LOCAL-BASE', 1);
    const serverA = new MemoryTeamServer();
    serverA.current = { revision: 'rev-0', data: remoteDataWithItem({ id: 'team-a-item', mpn: 'TEAM-A-ONLY', qty: 5 }) };
    const serverB = new MemoryTeamServer();
    serverB.current = { revision: 'rev-0', data: remoteDataWithItem({ id: 'team-b-item', mpn: 'TEAM-B-ONLY', qty: 7 }) };

    const [previewA, previewB] = await Promise.all([previewTeam(repoA, serverA), previewTeam(repoB, serverB)]);
    expect(models(previewA.merged)).toEqual(['LOCAL-BASE', 'TEAM-A-ONLY']);
    expect(models(previewB.merged)).toEqual(['LOCAL-BASE', 'TEAM-B-ONLY']);
    expect(models(serverB.current!.data)).toEqual(['LOCAL-BASE', 'TEAM-B-ONLY']);
    expect(models(await repoA.loadSyncData())).toEqual(['LOCAL-BASE']);

    const savedA = teamConfig('https://team-a.example.com', 'token-a');
    await withSyncTargetBindingLock(async () => {
      const team = await repoA.getServerStorageConfig();
      expect(team).toBeNull();
      await repoA.runExclusive(() => repoA.applyMergedUnlocked(previewA.merged, savedA));
    });

    let bRejected = false;
    await withSyncTargetBindingLock(async () => {
      const [git, team] = await Promise.all([repoB.getSyncConfig(), repoB.getServerStorageConfig()]);
      if (git?.token || team?.enabled) {
        bRejected = true;
        return;
      }
      const savedB = teamConfig('https://team-b.example.com', 'token-b');
      await repoB.runExclusive(() => repoB.applyMergedUnlocked(previewB.merged, savedB));
    });
    expect(bRejected).toBe(true);
    expect(models(await repoB.loadSyncData())).toEqual(['LOCAL-BASE', 'TEAM-A-ONLY']);
    expect(await repoB.getServerStorageConfig()).toMatchObject({ serverUrl: savedA.serverUrl });
    expect(models(serverB.current!.data)).toEqual(['LOCAL-BASE', 'TEAM-B-ONLY']);
  });
});

/* ------------------------------ G06 ------------------------------ */

class DelayedFirstPutGit implements GitSyncClient {
  exists = false;
  content = '';
  version = 0;
  putCalls = 0;
  private startedResolve!: () => void;
  readonly firstPutStarted = new Promise<void>((resolve) => {
    this.startedResolve = resolve;
  });
  private releaseResolve!: () => void;
  private readonly firstPutRelease = new Promise<void>((resolve) => {
    this.releaseResolve = resolve;
  });

  releaseFirstPut(): void {
    this.releaseResolve();
  }

  async getFile(): Promise<GitFileInfo> {
    return {
      exists: this.exists,
      content: this.exists ? this.content : null,
      version: this.exists ? String(this.version) : null,
      revision: this.exists ? String(this.version) : null
    };
  }

  async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
    this.putCalls += 1;
    if (this.putCalls === 1) {
      // 模拟写入已到达远端、但成功响应在网络上延迟返回。
      this.exists = true;
      this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
      this.version = 1;
      const response = { version: '1', revision: '1', commit: 'commit-1' };
      this.startedResolve();
      await this.firstPutRelease;
      return response;
    }
    if ((args.version ?? null) !== String(this.version)) {
      throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
    }
    this.exists = true;
    this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
    this.version += 1;
    return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
  }
}

describe('G06 同步口令并发回写与跨设备新口令', () => {
  it('旧任务成功响应迟到时不能把已更新的口令回滚，之后普通同步可直接成功', async () => {
    const repo = setupRepo('g06-old-task');
    await repo.init();
    await repo.saveSyncConfig(syncConfig({ encryption: true, passphrase: 'old-pass-123', lastSyncAt: null }));
    await addItem(repo, 'BASE', 2);
    const git = new DelayedFirstPutGit();
    const oldRefresh = vi.fn(async () => ({}));
    const oldTask = runGitSyncTask({ repo, git, refresh: oldRefresh });
    await git.firstPutStarted;

    const securityRefresh = vi.fn(async () => ({}));
    const security = await runGitSyncTask({
      repo,
      git,
      refresh: securityRefresh,
      overrides: {
        encryption: true,
        passphrase: 'new-pass-123',
        decodePassphrases: ['old-pass-123', 'new-pass-123']
      }
    });
    expect(security.ok).toBe(true);
    expect((await repo.getSyncConfig())?.passphrase).toBe('new-pass-123');

    git.releaseFirstPut();
    const old = await oldTask;
    expect(old.ok).toBe(false);
    expect(old.aborted).toBe(true);
    const saved = await repo.getSyncConfig();
    expect(saved?.passphrase).toBe('new-pass-123');
    expect(saved?.lastStatus).toBe('success');
    expect(oldRefresh).not.toHaveBeenCalled();

    const remote = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'new-pass-123');
    expect(remote.items.find((item) => item.mpn === 'BASE')?.stock).toBe(2);

    // 安全设置保存后，不带 overrides 的下一轮普通同步应直接读取新加密配置成功。
    await addItem(repo, 'AFTER-CHANGE', 3);
    const retry = await runGitSyncTask({ repo, git, refresh: vi.fn(async () => ({})) });
    expect(retry.ok).toBe(true);
    const after = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'new-pass-123');
    expect(after.items.map((item) => item.mpn).sort()).toEqual(['AFTER-CHANGE', 'BASE']);
    expect((await repo.getSyncConfig())?.passphrase).toBe('new-pass-123');
  });

  it('已同步过的第二台设备输入新口令后可读取远端新加密并成功同步', async () => {
    const repoA = setupRepo('g06-a');
    await repoA.init();
    await repoA.saveSyncConfig(syncConfig({ encryption: true, passphrase: 'new-pass-456' }));
    await addItem(repoA, 'REMOTE-ITEM', 4);
    // 先让设备 A 正常初始化远端。
    class PlainGit implements GitSyncClient {
      exists = false;
      content = '';
      version = 0;
      async getFile(): Promise<GitFileInfo> {
        return {
          exists: this.exists,
          content: this.exists ? this.content : null,
          version: this.exists ? String(this.version) : null,
          revision: this.exists ? String(this.version) : null
        };
      }
      async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
        if ((args.version ?? null) !== (this.exists ? String(this.version) : null)) {
          throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
        }
        this.exists = true;
        this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
        this.version += 1;
        return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
      }
    }
    const serverGit = new PlainGit();
    const initial = await runGitSyncTask({ repo: repoA, git: serverGit, refresh: vi.fn(async () => ({})) });
    expect(initial.ok).toBe(true);

    const repoB = setupRepo('g06-b');
    await repoB.init();
    await repoB.saveSyncConfig(syncConfig({ encryption: true, passphrase: 'old-pass-456' }));
    await addItem(repoB, 'LOCAL-ITEM', 1);
    const renewal = await runGitSyncTask({
      repo: repoB,
      git: serverGit,
      refresh: vi.fn(async () => ({})),
      overrides: {
        encryption: true,
        passphrase: 'new-pass-456',
        decodePassphrase: 'old-pass-456',
        decodePassphrases: ['old-pass-456', 'new-pass-456']
      }
    });
    expect(renewal.ok).toBe(true);
    const savedB = await repoB.getSyncConfig();
    expect(savedB?.encryption).toBe(true);
    expect(savedB?.passphrase).toBe('new-pass-456');
    const localNames = (await repoB.loadAll()).items.map((item) => item.mpn).sort();
    expect(localNames).toEqual(['LOCAL-ITEM', 'REMOTE-ITEM']);
    const remote = await decodeSyncEnvelope(parseSyncEnvelope(serverGit.content), 'new-pass-456');
    expect(remote.items.map((item) => item.mpn).sort()).toEqual(['LOCAL-ITEM', 'REMOTE-ITEM']);
  });
});
