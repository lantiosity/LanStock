import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitFileInfo, GitPutFileResponse, GitRepoInfo } from '@shared/contracts';
import type { ServerStorageConfig, SyncConfig, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { decodeSyncEnvelope, parseSyncEnvelope } from '@/lib/sync/crypto';
import {
  assertGitSyncSessionActive,
  gitSyncSessionKey,
  releaseConflictingGitBinding,
  runGitSyncTask,
  runSync,
  withSyncTargetBindingLock,
  type GitSyncClient,
  type GitSyncTaskRepository
} from '@/lib/sync/engine';
import {
  assertTeamServerConnectAllowed,
  isServerSyncAborted,
  runServerSync,
  type ServerStorageTransport
} from '@/lib/storage/engine';

const openDbs: LanStockDB[] = [];
let seq = 0;

async function makeRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-review-targets-${Date.now()}-${++seq}`);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex());
  await repo.init();
  return repo;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

const repoInfo: GitRepoInfo = {
  provider: 'github',
  id: '1',
  owner: 'lan',
  name: 'lanstock-sync',
  fullName: 'lan/lanstock-sync',
  branch: 'main',
  url: 'https://github.com/lan/lanstock-sync',
  private: true,
  description: ''
};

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
    encryption: false,
    passphrase: '',
    autoSync: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSyncAt: null,
    lastStatus: 'idle',
    lastMessage: '',
    lastError: '',
    lastRemoteVersion: null,
    lastRemoteRevision: null,
    lastSummary: '',
    ...overrides
  };
}

function teamConfig(overrides: Partial<ServerStorageConfig> = {}): ServerStorageConfig {
  return {
    enabled: true,
    serverUrl: 'https://team.example.com',
    token: 'team-secret-token',
    serverName: '团队库存服务器',
    lastSyncAt: null,
    lastStatus: 'idle',
    lastError: '',
    lastRevision: null,
    ...overrides
  };
}

function addItem(repo: InventoryRepository, mpn: string, qty = 1) {
  return repo.inbound(
    [{ mpn, lcscCode: `C-${mpn}`, location: 'A-01', batch: 'B1', qty, unitCost: 5 }],
    { method: 'manual', actor: '测试员', title: `入库 ${mpn}` }
  );
}

/** 模拟 Git 远端；可在读取/写入前插入等待或失败，用于构造断开/切换时序。 */
class FakeGit implements GitSyncClient {
  exists = false;
  content = '';
  version = 1;
  getCalls = 0;
  putCalls = 0;
  beforeGet?: () => Promise<void> | void;
  beforePut?: (args: Parameters<GitSyncClient['putFile']>[0]) => Promise<void> | void;

  async getFile(): Promise<GitFileInfo> {
    this.getCalls += 1;
    if (this.beforeGet) await this.beforeGet();
    return {
      exists: this.exists,
      content: this.exists ? this.content : null,
      version: this.exists ? String(this.version) : null,
      revision: this.exists ? String(this.version) : null
    };
  }

  async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
    this.putCalls += 1;
    if (this.beforePut) await this.beforePut(args);
    const currentVersion = this.exists ? String(this.version) : null;
    if (currentVersion !== (args.version ?? null)) {
      throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
    }
    this.exists = true;
    this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
    this.version += 1;
    return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 带修订号的模拟团队服务器。 */
class MemoryTeamServer {
  current: { revision: string; data: SyncData } | null = null;
  version = 0;
  getCalls = 0;
  putCalls = 0;
  beforeGet?: () => Promise<void> | void;

  seed(data: SyncData): void {
    this.version += 1;
    this.current = { revision: `rev-${this.version}`, data: JSON.parse(JSON.stringify(data)) as SyncData };
  }

  transport(): ServerStorageTransport {
    return {
      getSnapshot: async () => {
        this.getCalls += 1;
        if (this.beforeGet) await this.beforeGet();
        return this.current
          ? { exists: true, revision: this.current.revision, updatedAt: '2026-01-02T00:00:00.000Z', data: JSON.parse(JSON.stringify(this.current.data)) as SyncData }
          : { exists: false, revision: null, updatedAt: null, data: null };
      },
      putSnapshot: async (baseRevision, data) => {
        this.putCalls += 1;
        if ((this.current?.revision ?? null) !== baseRevision) {
          throw Object.assign(new Error('团队库存已被其他设备更新'), { code: 'CONFLICT', status: 409 });
        }
        const revision = `rev-${++this.version}`;
        this.current = { revision, data: JSON.parse(JSON.stringify(data)) as SyncData };
        return { revision, updatedAt: '2026-01-02T00:00:00.000Z' };
      }
    };
  }
}

async function teamSync(repo: InventoryRepository, server: MemoryTeamServer, assertSessionActive?: () => Promise<void>) {
  return runServerSync({
    transport: server.transport(),
    withLock: (fn) => repo.runExclusive(fn),
    loadLocal: () => repo.loadSyncData(),
    applyMerged: (data) => repo.applyMergedUnlocked(data),
    device: await repo.getDeviceInfo(),
    assertSessionActive
  });
}

function wrapRepo(repo: InventoryRepository, overrides: Partial<GitSyncTaskRepository> = {}): GitSyncTaskRepository {
  return {
    getServerStorageConfig: () => repo.getServerStorageConfig(),
    getSyncConfig: () => repo.getSyncConfig(),
    saveSyncConfig: (config) => repo.saveSyncConfig(config),
    appendSyncLog: (entry) => repo.appendSyncLog(entry),
    getDeviceInfo: () => repo.getDeviceInfo(),
    runExclusive: (fn) => repo.runExclusive(fn),
    loadSyncData: () => repo.loadSyncData(),
    applyMergedUnlocked: (data) => repo.applyMergedUnlocked(data),
    ...overrides
  };
}

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

describe('N01 Git 同步断开后的旧任务取消', () => {
  it('等待远端读取时断开并新增 6 件：旧任务不上传、不写回配置/日志、不刷新状态', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await repo.saveSyncConfig(syncConfig());
    const git = new FakeGit();
    const started = deferred();
    const gate = deferred();
    git.beforeGet = async () => {
      started.resolve();
      await gate.promise;
    };
    const refresh = vi.fn(async () => ({}));
    const task = runGitSyncTask({ repo, git, refresh });

    await started.promise;
    // 等待远端响应期间：断开（清空配置与日志）并新增 6 件
    await withSyncTargetBindingLock(async () => {
      await repo.saveSyncConfig(null);
      await repo.clearSyncLogs();
    });
    await addItem(repo, 'POST-DISCONNECT', 6);
    gate.resolve();
    const outcome = await task;

    expect(outcome.ok).toBe(false);
    expect(outcome.aborted).toBe(true);
    expect(git.putCalls).toBe(0);
    expect(git.exists).toBe(false);
    // 旧任务不得恢复已清空配置、不得覆盖日志、不得刷新状态
    expect(await repo.getSyncConfig()).toBeNull();
    expect(await repo.getSyncLogs()).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
    const items = (await repo.loadAll()).items;
    expect(items.map((item) => item.mpn).sort()).toEqual(['BASE', 'POST-DISCONNECT']);
    expect(items.find((item) => item.mpn === 'POST-DISCONNECT')!.stock).toBe(6);
  });

  it('取锁后写入本地前断开：旧合并结果不落库，仍保留断开后新增的数据', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await repo.saveSyncConfig(syncConfig());
    const git = new FakeGit();
    const refresh = vi.fn(async () => ({}));
    let interleaved = false;
    const wrapped = wrapRepo(repo, {
      runExclusive: async <T,>(fn: () => Promise<T>): Promise<T> => {
        if (!interleaved) {
          interleaved = true;
          // 远端已读取并通过第一次检查，取锁前另一标签页断开并新增本地数据
          await repo.saveSyncConfig(null);
          await repo.clearSyncLogs();
          await addItem(repo, 'POST-DISCONNECT', 6);
        }
        return repo.runExclusive(fn);
      }
    });

    const outcome = await runGitSyncTask({ repo: wrapped, git, refresh });

    expect(interleaved).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(outcome.aborted).toBe(true);
    expect(git.putCalls).toBe(0);
    expect(await repo.getSyncConfig()).toBeNull();
    expect(await repo.getSyncLogs()).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
    expect((await repo.loadAll()).items.map((item) => item.mpn).sort()).toEqual(['BASE', 'POST-DISCONNECT']);
  });

  it('上传请求等待期间断开：旧任务不写回配置/日志、不刷新，也不把断开后新增数据算进本次上传', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await repo.saveSyncConfig(syncConfig());
    const git = new FakeGit();
    const started = deferred();
    const gate = deferred();
    git.beforePut = async () => {
      started.resolve();
      await gate.promise;
    };
    const refresh = vi.fn(async () => ({}));
    const task = runGitSyncTask({ repo, git, refresh });

    await started.promise;
    await withSyncTargetBindingLock(async () => {
      await repo.saveSyncConfig(null);
      await repo.clearSyncLogs();
    });
    await addItem(repo, 'POST-DISCONNECT', 6);
    gate.resolve();
    const outcome = await task;

    expect(outcome.ok).toBe(false);
    expect(outcome.aborted).toBe(true);
    expect(git.putCalls).toBe(1);
    expect(await repo.getSyncConfig()).toBeNull();
    expect(await repo.getSyncLogs()).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
    // 已发出的上传只包含断开前已合并的快照，不含断开后新增数据
    const env = parseSyncEnvelope(git.content);
    expect(env.encrypted).toBe(false);
    if (!env.encrypted) {
      expect(env.data.items.map((item) => item.mpn)).toEqual(['BASE']);
    }
    const items = (await repo.loadAll()).items;
    expect(items.map((item) => item.mpn).sort()).toEqual(['BASE', 'POST-DISCONNECT']);
  });

  it('退出后重新连接：新绑定任务立即完成并写入新配置，旧任务随后被取消且不能覆盖新配置/日志', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    const configA = syncConfig({ createdAt: '2026-01-01T00:00:00.000Z', token: 'git-token-A' });
    await repo.saveSyncConfig(configA);
    const git = new FakeGit();
    let firstGet = true;
    const started = deferred();
    const gate = deferred();
    git.beforeGet = async () => {
      if (!firstGet) return;
      firstGet = false;
      started.resolve();
      await gate.promise;
    };
    const refreshOld = vi.fn(async () => ({}));
    const oldTask = runGitSyncTask({ repo, git, refresh: refreshOld });
    await started.promise;

    // 断开并重新绑定到新的会话（createdAt/令牌不同）
    await withSyncTargetBindingLock(async () => {
      await repo.saveSyncConfig(null);
      await repo.clearSyncLogs();
    });
    await addItem(repo, 'NEW-CONNECTION', 2);
    const configB = syncConfig({ createdAt: '2026-01-01T00:00:09.000Z', token: 'git-token-B', lastStatus: 'idle' });
    await repo.saveSyncConfig(configB);

    const refreshNew = vi.fn(async () => ({}));
    const newOutcome = await runGitSyncTask({ repo, git, refresh: refreshNew });
    expect(newOutcome.ok).toBe(true);
    expect(git.putCalls).toBe(1);
    const savedB = await repo.getSyncConfig();
    expect(savedB?.createdAt).toBe(configB.createdAt);
    expect(savedB?.token).toBe('git-token-B');
    expect(savedB?.lastStatus).toBe('success');
    expect((await repo.getSyncLogs()).length).toBe(1);

    // 释放旧任务：它必须被取消，且不得覆盖新绑定配置或追加日志/触发刷新
    gate.resolve();
    const oldOutcome = await oldTask;
    expect(oldOutcome.ok).toBe(false);
    expect(oldOutcome.aborted).toBe(true);
    expect(refreshOld).not.toHaveBeenCalled();
    expect(refreshNew).toHaveBeenCalledTimes(1);
    expect(git.putCalls).toBe(1);
    const afterOld = await repo.getSyncConfig();
    expect(afterOld?.createdAt).toBe(configB.createdAt);
    expect(afterOld?.token).toBe('git-token-B');
    expect(afterOld?.lastStatus).toBe('success');
    expect((await repo.getSyncLogs()).length).toBe(1);
    expect((await repo.getSyncLogs())[0].status).toBe('success');
    expect((await repo.loadAll()).items.map((item) => item.mpn).sort()).toEqual(['BASE', 'NEW-CONNECTION']);
    const env = parseSyncEnvelope(git.content);
    if (!env.encrypted) {
      expect(env.data.items.map((item) => item.mpn).sort()).toEqual(['BASE', 'NEW-CONNECTION']);
    }
  });

  it('会话校验：仓库/令牌/创建时间/安全设置任一变化或启用团队存储都会使旧会话失效', async () => {
    const repo = await makeRepo();
    const config = syncConfig({ createdAt: '2026-01-01T00:00:00.000Z' });
    await repo.saveSyncConfig(config);
    const key = gitSyncSessionKey(config)!;
    await expect(assertGitSyncSessionActive(repo, key)).resolves.toBeUndefined();
    // G06：口令/加密设置变化后旧任务必须失效，避免迟到成功把新设置回滚成旧值。
    await repo.saveSyncConfig({ ...config, passphrase: 'whatever', encryption: true });
    const securityKey = gitSyncSessionKey({ ...config, passphrase: 'whatever', encryption: true })!;
    expect(securityKey).not.toBe(key);
    await expect(assertGitSyncSessionActive(repo, key)).rejects.toMatchObject({ code: 'SYNC_ABORTED' });
    await expect(assertGitSyncSessionActive(repo, securityKey)).resolves.toBeUndefined();
    // 令牌变化
    await repo.saveSyncConfig({ ...config, passphrase: 'whatever', encryption: true, token: 'git-token-2' });
    await expect(assertGitSyncSessionActive(repo, securityKey)).rejects.toMatchObject({ code: 'SYNC_ABORTED' });
    // 新的创建时间（同仓库重新绑定）
    await repo.saveSyncConfig({ ...config, createdAt: '2026-01-02T00:00:00.000Z' });
    await expect(assertGitSyncSessionActive(repo, gitSyncSessionKey(config)!)).rejects.toMatchObject({ code: 'SYNC_ABORTED' });
    // 启用团队服务器后即使 Git 配置仍在也必须取消
    await repo.saveSyncConfig(config);
    await repo.saveServerStorageConfig(teamConfig());
    await expect(assertGitSyncSessionActive(repo, key)).rejects.toMatchObject({ code: 'SYNC_ABORTED' });
    expect(repoInfo.private).toBe(true);
  });
});

describe('N02 Git 绑定与团队连接互斥/会话校验', () => {
  it('团队连接等待服务器响应期间 Git 绑定完成：团队同步取消，不上传、不合并远端数据', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'PRIVATE-LOCAL', 3);
    const server = new MemoryTeamServer();
    const local = await repo.loadSyncData();
    // 团队服务器已有另一份数据，用于验证取消后不会写本地
    server.seed({
      ...local,
      items: local.items.map((item) => ({ ...item, mpn: 'TEAM-ONLY' })),
      movements: [],
      operations: []
    });
    const started = deferred();
    const gate = deferred();
    server.beforeGet = async () => {
      started.resolve();
      await gate.promise;
    };

    const teamTask = teamSync(repo, server, () => assertTeamServerConnectAllowed(repo));
    await started.promise;
    // 团队连接等待时 Git 绑定完成（写入 Git 同步配置并拉取了私有数据）
    await repo.saveSyncConfig(syncConfig());
    gate.resolve();
    const error = await teamTask.then(
      () => null,
      (err) => err
    );

    expect(isServerSyncAborted(error)).toBe(true);
    expect(server.putCalls).toBe(0);
    expect(server.current!.data.items.map((item) => item.mpn)).toEqual(['TEAM-ONLY']);
    // 未把本机数据上传到团队端，也未把团队端数据合并进本机
    expect((await repo.loadAll()).items.map((item) => item.mpn)).toEqual(['PRIVATE-LOCAL']);
    expect(await repo.getSyncConfig()).not.toBeNull();
  });

  it('Git 同步等待远端读取期间团队连接生效：Git 同步取消，清理冲突 Git 配置但不动团队配置与库存', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'GIT-PRIVATE', 2);
    const gitConfig = syncConfig();
    await repo.saveSyncConfig(gitConfig);
    const git = new FakeGit();
    const started = deferred();
    const gate = deferred();
    git.beforeGet = async () => {
      started.resolve();
      await gate.promise;
    };
    const refresh = vi.fn(async () => ({}));
    const task = runGitSyncTask({ repo, git, refresh });
    await started.promise;
    const team = teamConfig();
    await repo.saveServerStorageConfig(team);
    gate.resolve();
    const outcome = await task;

    expect(outcome.ok).toBe(false);
    expect(outcome.aborted).toBe(true);
    expect(git.putCalls).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
    // 冲突的 Git 配置被清理，团队配置与库存保持不变
    const cleaned = await releaseConflictingGitBinding(repo, gitSyncSessionKey(gitConfig));
    expect(cleaned).toBe(true);
    expect(await repo.getSyncConfig()).toBeNull();
    expect(await repo.getServerStorageConfig()).toEqual(team);
    expect((await repo.loadAll()).items.map((item) => item.mpn)).toEqual(['GIT-PRIVATE']);
  });

  it('冲突配置清理只在团队已启用且配置仍属于本次绑定时执行', async () => {
    const repo = await makeRepo();
    const gitConfig = syncConfig();
    await repo.saveSyncConfig(gitConfig);
    // 团队未启用时不清理
    expect(await releaseConflictingGitBinding(repo, gitSyncSessionKey(gitConfig))).toBe(false);
    expect(await repo.getSyncConfig()).not.toBeNull();
    // 团队已启用但 Git 已被新绑定替换：不得删除新绑定
    await repo.saveServerStorageConfig(teamConfig());
    const newer = syncConfig({ createdAt: '2026-01-03T00:00:00.000Z', token: 'git-token-new' });
    await repo.saveSyncConfig(newer);
    expect(await releaseConflictingGitBinding(repo, gitSyncSessionKey(gitConfig))).toBe(false);
    expect((await repo.getSyncConfig())?.createdAt).toBe(newer.createdAt);
    // 仍属于本次绑定才清理
    expect(await releaseConflictingGitBinding(repo, gitSyncSessionKey(newer))).toBe(true);
    expect(await repo.getSyncConfig()).toBeNull();
    expect((await repo.getServerStorageConfig())?.enabled).toBe(true);
  });

  it('绑定提交互斥：先到者落盘后，后到者以持久化配置为准拒绝，不产生两个目标并存的配置', async () => {
    const repo = await makeRepo();
    const team = teamConfig();
    // 场景 1：Git 先完成绑定提交，团队连接的提交阶段必须检测到 Git 配置并放弃保存
    await withSyncTargetBindingLock(async () => {
      const [teamNow, existing] = await Promise.all([repo.getServerStorageConfig(), repo.getSyncConfig()]);
      expect(teamNow).toBeNull();
      expect(existing).toBeNull();
      await repo.saveSyncConfig(syncConfig());
    });
    const teamCommit = await withSyncTargetBindingLock(async () => {
      const gitAfter = await repo.getSyncConfig();
      if (gitAfter?.token && gitAfter.repo) return 'conflict' as const;
      await repo.saveServerStorageConfig(team);
      return 'saved' as const;
    });
    expect(teamCommit).toBe('conflict');
    expect(await repo.getSyncConfig()).not.toBeNull();
    expect(await repo.getServerStorageConfig()).toBeNull();

    // 场景 2：团队先完成启用，Git 绑定的提交阶段必须放弃且不写入 Git 配置
    await repo.saveSyncConfig(null);
    await withSyncTargetBindingLock(async () => {
      await repo.saveServerStorageConfig(team);
    });
    const gitCommit = await withSyncTargetBindingLock(async () => {
      const teamAfter = await repo.getServerStorageConfig();
      if (teamAfter?.enabled) return 'conflict' as const;
      await repo.saveSyncConfig(syncConfig());
      return 'saved' as const;
    });
    expect(gitCommit).toBe('conflict');
    expect(await repo.getSyncConfig()).toBeNull();
    expect((await repo.getServerStorageConfig())?.enabled).toBe(true);
  });

  it('跨目标临界区互斥：并发的第二个提交必须等待第一个完成', async () => {
    const order: string[] = [];
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const first = withSyncTargetBindingLock(async () => {
      order.push('first-start');
      firstStarted.resolve();
      await releaseFirst.promise;
      order.push('first-end');
    });
    await firstStarted.promise;
    const second = withSyncTargetBindingLock(async () => {
      order.push('second');
    });
    // 让出微任务后第二个仍不能进入临界区
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['first-start']);
    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });
});

describe('N11 写入成功后读取失败不回滚同步设置', () => {
  it('runSync 写入成功但写后读取本机失败：返回已上传结果 + pending/警示，不抛出写入失败', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 2);
    const git = new FakeGit();
    let loadCalls = 0;
    const result = await runSync(
      { repo: repoInfo, token: 'git-token-1', encryption: true, passphrase: 'new-pass-123' },
      {
        git,
        withLock: (fn) => repo.runExclusive(fn),
        loadLocal: async () => {
          loadCalls += 1;
          if (loadCalls === 2) throw new Error('本机读取失败');
          return repo.loadSyncData();
        },
        applyMerged: (data) => repo.applyMergedUnlocked(data),
        device: await repo.getDeviceInfo()
      }
    );

    expect(loadCalls).toBe(2);
    expect(result.pushed).toBe(true);
    expect(result.pending).toBe(true);
    expect(result.postWriteWarning).toContain('本机读取失败');
    const env = parseSyncEnvelope(git.content);
    expect(env.encrypted).toBe(true);
    const uploaded = await decodeSyncEnvelope(env, 'new-pass-123');
    expect(uploaded.items.find((item) => item.mpn === 'BASE')?.stock).toBe(2);
  });

  it('换口令时新增入库且写入后读取失败：本机配置收敛到新口令，重试成功且数据保留', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    const oldConfig = syncConfig({ encryption: true, passphrase: 'old-pass-123' });
    await repo.saveSyncConfig(oldConfig);
    const git = new FakeGit();
    const refreshOk = vi.fn(async () => ({}));
    const initial = await runGitSyncTask({ repo, git, refresh: refreshOk });
    expect(initial.ok).toBe(true);
    expect((await repo.getSyncConfig())?.passphrase).toBe('old-pass-123');

    // 换口令前新增 2 件
    await addItem(repo, 'NEW-UNDER-NEW-PASS', 2);
    let loadCalls = 0;
    const flakyRepo = wrapRepo(repo, {
      loadSyncData: async () => {
        loadCalls += 1;
        if (loadCalls === 2) throw new Error('本机读取失败');
        return repo.loadSyncData();
      }
    });
    const refresh = vi.fn(async () => ({}));
    const outcome = await runGitSyncTask({
      repo: flakyRepo,
      git,
      refresh,
      overrides: { encryption: true, passphrase: 'new-pass-123', decodePassphrase: 'old-pass-123' },
      now: fixedNow
    });

    expect(loadCalls).toBe(2);
    expect(outcome.ok).toBe(true);
    expect(outcome.warning).toContain('本机读取失败');
    expect(refresh).toHaveBeenCalledTimes(1);
    // 本机设置已收敛到成功写入的新设置，而不是回滚成旧口令
    const saved = await repo.getSyncConfig();
    expect(saved?.encryption).toBe(true);
    expect(saved?.passphrase).toBe('new-pass-123');
    expect(saved?.lastStatus).toBe('success');
    expect(saved?.lastSyncAt).not.toBeNull();
    const logs = await repo.getSyncLogs();
    expect(logs[0]?.status).toBe('success');
    // 远端已用新口令写入且包含新增的 2 件；本机数据保留
    const env = parseSyncEnvelope(git.content);
    expect(env.encrypted).toBe(true);
    const uploaded = await decodeSyncEnvelope(env, 'new-pass-123');
    expect(uploaded.items.map((item) => item.mpn).sort()).toEqual(['BASE', 'NEW-UNDER-NEW-PASS']);
    expect(uploaded.items.find((item) => item.mpn === 'NEW-UNDER-NEW-PASS')?.stock).toBe(2);
    const local = await repo.loadSyncData();
    expect(local.items.find((item) => item.mpn === 'NEW-UNDER-NEW-PASS')?.stock).toBe(2);

    // 按界面逻辑重试（此时已保存配置的 lastSyncAt 存在，decodePassphrase 取新口令）成功
    const retry = await runGitSyncTask({
      repo,
      git,
      refresh,
      overrides: { encryption: true, passphrase: 'new-pass-123', decodePassphrase: 'new-pass-123' },
      now: fixedNow
    });
    expect(retry.ok).toBe(true);
    expect(retry.warning).toBeUndefined();
    expect((await repo.getSyncConfig())?.passphrase).toBe('new-pass-123');
    const afterRetry = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'new-pass-123');
    expect(afterRetry.items.find((item) => item.mpn === 'NEW-UNDER-NEW-PASS')?.stock).toBe(2);
  });

  it('写入成功后界面刷新失败：新设置保持生效，返回成功并附带刷新警示', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await repo.saveSyncConfig(syncConfig({ encryption: true, passphrase: 'old-pass-123' }));
    const git = new FakeGit();
    const initial = await runGitSyncTask({ repo, git, refresh: async () => ({}) });
    expect(initial.ok).toBe(true);
    await addItem(repo, 'SHOULD-KEEP', 2);

    const outcome = await runGitSyncTask({
      repo,
      git,
      refresh: async () => {
        throw new Error('界面刷新失败');
      },
      overrides: { encryption: true, passphrase: 'new-pass-123', decodePassphrase: 'old-pass-123' }
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.warning).toContain('刷新界面失败');
    const saved = await repo.getSyncConfig();
    expect(saved?.passphrase).toBe('new-pass-123');
    expect(saved?.lastStatus).toBe('success');
    const logs = await repo.getSyncLogs();
    expect(logs[0]?.status).toBe('success');
    const uploaded = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'new-pass-123');
    expect(uploaded.items.some((item) => item.mpn === 'SHOULD-KEEP')).toBe(true);
    // 后续正常刷新/重试可继续成功
    const retry = await runGitSyncTask({
      repo,
      git,
      refresh: async () => ({}),
      overrides: { encryption: true, passphrase: 'new-pass-123', decodePassphrase: 'new-pass-123' }
    });
    expect(retry.ok).toBe(true);
    expect(retry.warning).toBeUndefined();
  });

  it('远端写入失败（未成功写入）：保留旧设置、记录错误，不误报为成功', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await repo.saveSyncConfig(syncConfig({ encryption: true, passphrase: 'old-pass-123' }));
    const git = new FakeGit();
    await runGitSyncTask({ repo, git, refresh: async () => ({}) });
    const remoteBefore = git.content;
    await addItem(repo, 'NEW-DATA', 2);
    git.beforePut = async () => {
      throw new Error('网络写入失败');
    };
    const refresh = vi.fn(async () => ({}));
    const outcome = await runGitSyncTask({
      repo,
      git,
      refresh,
      overrides: { encryption: true, passphrase: 'new-pass-123', decodePassphrase: 'old-pass-123' }
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('网络写入失败');
    expect(git.content).toBe(remoteBefore);
    const saved = await repo.getSyncConfig();
    expect(saved?.encryption).toBe(true);
    expect(saved?.passphrase).toBe('old-pass-123');
    expect(saved?.lastStatus).toBe('error');
    expect(saved?.lastError).toContain('网络写入失败');
    expect((await repo.getSyncLogs())[0]?.status).toBe('error');
    // 写入失败后旧口令仍可解密远端；重试同一组新参数可以成功并收敛设置
    const stillOld = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'old-pass-123');
    expect(stillOld.items.some((item) => item.mpn === 'NEW-DATA')).toBe(false);
    git.beforePut = undefined;
    const retry = await runGitSyncTask({
      repo,
      git,
      refresh: async () => ({}),
      overrides: { encryption: true, passphrase: 'new-pass-123', decodePassphrase: 'old-pass-123' }
    });
    expect(retry.ok).toBe(true);
    expect((await repo.getSyncConfig())?.passphrase).toBe('new-pass-123');
    const afterRetry = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'new-pass-123');
    expect(afterRetry.items.some((item) => item.mpn === 'NEW-DATA')).toBe(true);
  });

  it('OAuth 刷新 RTT 期间口令被另一标签修改：仍保存已轮换的新 refreshToken 并保留新口令', async () => {
    const repo = await makeRepo();
    await addItem(repo, 'BASE', 1);
    await repo.saveSyncConfig(
      syncConfig({
        encryption: true,
        passphrase: 'old-pass-123',
        token: 'ghu-access-old',
        refreshToken: 'ghr-refresh-old',
        tokenExpiresAt: fixedNow().getTime() - 1000,
        refreshTokenExpiresAt: fixedNow().getTime() + 86_400_000
      })
    );
    const git = new FakeGit();
    const started = deferred();
    const gate = deferred();
    const oauthRefresh = vi.fn(async () => {
      started.resolve();
      await gate.promise;
      return {
        token: 'ghu-access-new',
        refreshToken: 'ghr-refresh-new',
        expiresIn: 3600,
        refreshTokenExpiresIn: 86_400
      };
    });
    const task = runGitSyncTask({ repo, git, oauthRefresh, now: fixedNow });
    await started.promise;
    // 模拟另一标签在刷新请求 RTT 期间修改同步口令（不改变仓库绑定身份）。
    await withSyncTargetBindingLock(async () => {
      const current = await repo.getSyncConfig();
      await repo.saveSyncConfig({ ...current!, passphrase: 'new-pass-456' });
    });
    gate.resolve();
    const outcome = await task;
    expect(oauthRefresh).toHaveBeenCalledTimes(1);
    expect(oauthRefresh).toHaveBeenCalledWith('github', 'ghr-refresh-old', undefined);
    const saved = await repo.getSyncConfig();
    expect(saved).toMatchObject({
      token: 'ghu-access-new',
      refreshToken: 'ghr-refresh-new',
      encryption: true,
      passphrase: 'new-pass-456'
    });
    expect(outcome.ok).toBe(true);
    expect(git.putCalls).toBe(1);
    const uploaded = await decodeSyncEnvelope(parseSyncEnvelope(git.content), 'new-pass-456');
    expect(uploaded.items.some((item) => item.mpn === 'BASE')).toBe(true);
  });
});
