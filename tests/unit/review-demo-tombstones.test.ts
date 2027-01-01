import { afterEach, describe, expect, it } from 'vitest';
import type { GitFileInfo, GitPutFileResponse, GitRepoInfo } from '@shared/contracts';
import type { Item, Movement, Operation, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { seedDemoData } from '@/db/demo';
import { AsyncMutex } from '@/lib/lock';
import { emptySyncData, mergeSyncData } from '@/lib/sync/merge';
import { runSync, type GitSyncClient } from '@/lib/sync/engine';
import { validateSyncData } from '@/lib/sync/crypto';
import { planHistoryCompaction } from '@/lib/sync/compaction';
import { buildLocalBackupPayload } from '@/lib/exporters';
import { normalizeBackupData } from '@/db/repository/backup';
import { STORAGE_KEYS } from '@/lib/constants';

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

const openDbs: LanStockDB[] = [];
let seq = 0;
async function makeRepo(): Promise<InventoryRepository> {
  const db = createDb(`lanstock-demo-tombstone-${Date.now()}-${++seq}`);
  openDbs.push(db);
  const repo = createRepository(db, new AsyncMutex());
  await repo.init();
  return repo;
}
afterEach(async () => {
  while (openDbs.length) {
    const db = openDbs.pop()!;
    db.close();
    await db.delete();
  }
});

class FakeGit implements GitSyncClient {
  exists = false;
  content = '';
  version = 1;

  async getFile(): Promise<GitFileInfo> {
    return {
      exists: this.exists,
      content: this.exists ? this.content : null,
      version: this.exists ? String(this.version) : null,
      revision: this.exists ? String(this.version) : null
    };
  }

  async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
    if ((this.exists ? String(this.version) : null) !== (args.version ?? null)) {
      throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
    }
    this.exists = true;
    this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
    this.version += 1;
    return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
  }
}

async function syncRepo(repo: InventoryRepository, git: GitSyncClient) {
  const device = await repo.getDeviceInfo();
  return runSync(
    { repo: repoInfo, token: 'fake-token', encryption: false, passphrase: '' },
    {
      git,
      withLock: (fn) => repo.runExclusive(fn),
      loadLocal: () => repo.loadSyncData(),
      applyMerged: (data) => repo.applyMergedUnlocked(data),
      device,
      now: () => new Date('2026-06-01T00:00:00.000Z')
    }
  );
}

describe('清除演示数据后的同步墓碑', () => {
  it('清除后记录物料/单据/流水墓碑，与含演示数据的旧快照合并不会复活', async () => {
    const repo = await makeRepo();
    await seedDemoData(repo);
    const oldRemote = await repo.loadSyncData();
    const demoItemIds = oldRemote.items.filter((item) => item.isDemo).map((item) => item.id).sort();
    const demoMovementIds = oldRemote.movements.filter((movement) => movement.isDemo).map((movement) => movement.id).sort();
    const demoOperationIds = oldRemote.operations.filter((operation) => operation.isDemo).map((operation) => operation.id).sort();
    expect(demoItemIds.length).toBeGreaterThan(0);
    expect(demoMovementIds.length).toBeGreaterThan(0);
    expect(demoOperationIds.length).toBeGreaterThan(0);

    await repo.clearDemoData();
    const cleared = await repo.loadSyncData();
    expect(cleared.items).toEqual([]);
    expect(cleared.movements).toEqual([]);
    expect(cleared.operations).toEqual([]);
    expect(cleared.suppressedItemIds).toEqual(demoItemIds);
    expect(cleared.suppressedMovementIds).toEqual(demoMovementIds);
    expect(cleared.suppressedOperationIds).toEqual(demoOperationIds);

    for (const [left, right] of [[cleared, oldRemote], [oldRemote, cleared]] as const) {
      const merged = mergeSyncData(left, right).merged;
      expect(merged.items).toEqual([]);
      expect(merged.movements).toEqual([]);
      expect(merged.operations).toEqual([]);
      expect(merged.suppressedItemIds).toEqual(demoItemIds);
      expect(merged.suppressedOperationIds).toEqual(demoOperationIds);
      expect(() => validateSyncData(merged)).not.toThrow();
    }
    // 合并后不再含演示标记，历史压缩不会因旧快照里的演示数据被阻断。
    expect(() =>
      planHistoryCompaction(mergeSyncData(cleared, oldRemote).merged, {
        cutoffAt: '2026-05-01T00:00:00.000Z',
        now: new Date('2026-06-01T00:00:00.000Z')
      })
    ).toThrow(/没有早于/);
  });

  it('清除演示数据后的下一次同步会清理远端旧演示数据，且不会重新写回本机', async () => {
    const git = new FakeGit();
    const repo = await makeRepo();
    await seedDemoData(repo);
    const first = await syncRepo(repo, git);
    expect(first.pushed).toBe(true);
    expect(git.exists).toBe(true);
    await repo.clearDemoData();
    const cleared = await repo.loadSyncData();
    expect(cleared.items).toEqual([]);

    const second = await syncRepo(repo, git);
    expect(second.pushed).toBe(true);
    const local = await repo.loadSyncData();
    expect(local.items).toEqual([]);
    expect(local.movements).toEqual([]);
    expect(local.operations).toEqual([]);
    expect(local.suppressedItemIds).toHaveLength(cleared.suppressedItemIds!.length);
    expect(local.suppressedOperationIds).toHaveLength(cleared.suppressedOperationIds!.length);
    const remoteText = git.content;
    expect(remoteText).not.toContain('isDemo');
  });

  it('完整备份与恢复保留墓碑，恢复后仍能过滤旧快照中的演示数据', async () => {
    const repo = await makeRepo();
    await seedDemoData(repo);
    const oldRemote = await repo.loadSyncData();
    await repo.clearDemoData();
    const cleared = await repo.loadSyncData();
    const payload = buildLocalBackupPayload(cleared, '测试工作区');
    expect(payload.data.suppressedItemIds).toEqual(cleared.suppressedItemIds);
    expect(payload.data.suppressedOperationIds).toEqual(cleared.suppressedOperationIds);
    const normalized = normalizeBackupData(payload.data);
    expect(normalized.suppressedItemIds).toEqual(cleared.suppressedItemIds);
    expect(normalized.suppressedOperationIds).toEqual(cleared.suppressedOperationIds);
    expect(normalized.suppressedMovementIds).toEqual(cleared.suppressedMovementIds);

    const restored = await makeRepo();
    await restored.restoreBackup(payload.data);
    const loaded = await restored.loadSyncData();
    expect(loaded.suppressedItemIds).toEqual(cleared.suppressedItemIds);
    expect(loaded.suppressedOperationIds).toEqual(cleared.suppressedOperationIds);
    const merged = mergeSyncData(loaded, oldRemote).merged;
    expect(merged.items).toEqual([]);
    expect(merged.movements).toEqual([]);
    expect(merged.operations).toEqual([]);
  });

  it('旧同步快照缺少墓碑数组仍可合并，且不会误删其它真实数据', () => {
    const old: SyncData = {
      ...emptySyncData('2026-01-01T00:00:00.000Z'),
      items: [
        {
          id: 'demo-item',
          lcscCode: 'C1',
          mpn: 'DEMO',
          brand: '',
          pkg: '',
          category: '',
          description: '',
          params: {},
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          location: '',
          batch: '',
          stock: 1,
          minStock: 0,
          unitCost: 1,
          moq: 0,
          notes: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          deletedAt: null,
          lww: '0000000000001:000000:dev',
          isDemo: true
        } as Item,
        {
          id: 'real-item',
          lcscCode: 'C2',
          mpn: 'REAL',
          brand: '',
          pkg: '',
          category: '',
          description: '',
          params: {},
          datasheetUrl: '',
          productUrl: '',
          imageUrl: '',
          supplier: '',
          location: '',
          batch: '',
          stock: 3,
          minStock: 0,
          unitCost: 2,
          moq: 0,
          notes: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          deletedAt: null,
          lww: '0000000000001:000001:dev'
        } as Item
      ],
      movements: [
        {
          id: 'demo-mv',
          operationId: 'demo-op',
          itemId: 'demo-item',
          itemLabel: 'DEMO',
          itemMeta: { mpn: 'DEMO', lcscCode: 'C1', pkg: '', location: '', batch: '' },
          type: 'in',
          delta: 1,
          unitCost: 1,
          project: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          actor: '系统',
          note: '',
          source: 'manual',
          isDemo: true
        } as Movement,
        {
          id: 'real-mv',
          operationId: 'real-op',
          itemId: 'real-item',
          itemLabel: 'REAL',
          itemMeta: { mpn: 'REAL', lcscCode: 'C2', pkg: '', location: '', batch: '' },
          type: 'in',
          delta: 3,
          unitCost: 2,
          project: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          actor: '系统',
          note: '',
          source: 'manual'
        } as Movement
      ],
      operations: [
        {
          id: 'demo-op',
          kind: 'inbound',
          method: 'manual',
          title: 'DEMO',
          ref: '',
          project: '',
          actor: '系统',
          note: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          isDemo: true
        } as Operation,
        {
          id: 'real-op',
          kind: 'inbound',
          method: 'manual',
          title: 'REAL',
          ref: '',
          project: '',
          actor: '系统',
          note: '',
          createdAt: '2026-01-01T00:00:00.000Z'
        } as Operation
      ]
    };
    const cleared: SyncData = {
      ...emptySyncData('2026-01-02T00:00:00.000Z'),
      suppressedItemIds: ['demo-item'],
      suppressedOperationIds: ['demo-op'],
      suppressedMovementIds: ['demo-mv']
    };
    const merged = mergeSyncData(cleared, old).merged;
    expect(merged.items.map((item) => item.id)).toEqual(['real-item']);
    expect(merged.movements.map((movement) => movement.id)).toEqual(['real-mv']);
    expect(merged.operations.map((operation) => operation.id)).toEqual(['real-op']);
    expect(merged.items[0]).toMatchObject({ stock: 3, unitCost: 2 });
    expect(merged.suppressedItemIds).toEqual(['demo-item']);
    expect(merged.suppressedOperationIds).toEqual(['demo-op']);
    expect(merged.suppressedMovementIds).toEqual(['demo-mv']);
  });

  it('挂有真实流水的演示单据转为真实后，合并旧快照不会恢复演示标记并阻塞压缩', async () => {
    const repo = await makeRepo();
    await seedDemoData(repo);
    const old = await repo.loadSyncData();
    const demoMove = old.movements.find((movement) => movement.isDemo)!;
    const demoOp = old.operations.find((operation) => operation.id === demoMove.operationId && operation.isDemo)!;
    const realMove: Movement = {
      ...demoMove,
      id: 'real-extra-movement',
      type: 'in',
      delta: 1,
      unitCost: 1,
      note: '真实流水',
      createdAt: new Date().toISOString()
    };
    delete realMove.isDemo;
    await repo.db.movements.put(realMove);
    await repo.clearDemoData();
    const cleared = await repo.loadSyncData();
    expect(cleared.operations.find((operation) => operation.id === demoOp.id)?.isDemo).toBeUndefined();
    expect(cleared.items.find((item) => item.id === demoMove.itemId)?.isDemo).toBeUndefined();
    expect(cleared.movements.some((movement) => movement.id === demoMove.id)).toBe(false);
    expect(cleared.movements.some((movement) => movement.id === realMove.id)).toBe(true);

    const merged = mergeSyncData(cleared, old).merged;
    expect(merged.operations.find((operation) => operation.id === demoOp.id)?.isDemo).toBeUndefined();
    expect(merged.items.some((item) => item.isDemo)).toBe(false);
    expect(merged.movements.some((movement) => movement.isDemo || movement.id === demoMove.id)).toBe(false);
    expect(mergeSyncData(merged, merged).merged.operations.find((operation) => operation.id === demoOp.id)?.isDemo).toBeUndefined();
    expect(() =>
      planHistoryCompaction(merged, {
        cutoffAt: new Date(Date.now() + 60_000).toISOString(),
        now: new Date(Date.now() + 120_000)
      })
    ).not.toThrow(/演示数据/);
  });

  it('清除演示数据同时墓碑别名条目与离线演示单据/撤销，旧快照无法复活且不锁死压缩', async () => {
    const repo = await makeRepo();
    await seedDemoData(repo);
    const old = await repo.loadSyncData();
    const demoItem = old.items.find((item) => item.isDemo)!;
    const demoMove = old.movements.find((movement) => movement.itemId === demoItem.id)!;
    const ghostAliasId = 'demo-alias-ghost';
    await repo.db.meta.put({
      key: STORAGE_KEYS.itemAliases,
      value: { [ghostAliasId]: demoItem.id }
    });

    const createdAt = new Date().toISOString();
    const offlineOut: Operation = {
      id: 'offline-demo-out',
      kind: 'outbound',
      method: 'quick',
      title: '离线演示出库',
      ref: '',
      project: '',
      actor: '我',
      note: '',
      createdAt,
      isDemo: true
    };
    const offlineUndo: Operation = {
      id: 'offline-demo-undo',
      kind: 'reversal',
      method: 'undo',
      title: '离线演示撤销',
      ref: '',
      project: '',
      actor: '我',
      note: '',
      createdAt,
      reversesOperationId: offlineOut.id,
      isDemo: true
    };
    const baseMovement = {
      itemId: demoItem.id,
      itemLabel: demoItem.mpn,
      itemMeta: {
        mpn: demoItem.mpn,
        lcscCode: demoItem.lcscCode,
        pkg: demoItem.pkg,
        location: demoItem.location,
        batch: demoItem.batch
      },
      project: '',
      createdAt,
      actor: '我',
      note: '',
      source: 'quick' as const,
      unitCost: 1,
      isDemo: true
    };
    const offlineMoves: Movement[] = [
      {
        ...baseMovement,
        id: 'offline-demo-mv-out',
        operationId: offlineOut.id,
        type: 'out',
        delta: -1
      },
      {
        ...baseMovement,
        id: 'offline-demo-mv-undo',
        operationId: offlineUndo.id,
        type: 'in',
        delta: 1,
        source: 'system',
        isReversal: true,
        reversesOperationId: offlineOut.id
      }
    ];
    const ghostItem: Item = {
      ...demoItem,
      id: ghostAliasId,
      createdAt,
      updatedAt: createdAt,
      stock: 6,
      deletedAt: null
    };
    const oldWithOffline: SyncData = {
      ...old,
      items: [...old.items, ghostItem],
      movements: [...old.movements, ...offlineMoves],
      operations: [...old.operations, offlineOut, offlineUndo],
      itemAliases: { [ghostAliasId]: demoItem.id }
    };
    expect(demoMove).toBeTruthy();

    await repo.clearDemoData();
    const cleared = await repo.loadSyncData();
    expect(cleared.suppressedItemIds).toEqual(expect.arrayContaining([demoItem.id, ghostAliasId]));
    expect(cleared.itemAliases).toEqual({});
    expect(cleared.operations.some((operation) => operation.id === offlineOut.id || operation.id === offlineUndo.id)).toBe(false);

    const merged = mergeSyncData(cleared, oldWithOffline).merged;
    expect(merged.items).toEqual([]);
    expect(merged.movements).toEqual([]);
    expect(merged.operations).toEqual([]);
    expect(merged.suppressedItemIds).toEqual(expect.arrayContaining([demoItem.id, ghostAliasId]));
    expect(() => validateSyncData(merged)).not.toThrow();
    expect(() =>
      planHistoryCompaction(merged, {
        cutoffAt: new Date(Date.now() + 60_000).toISOString(),
        now: new Date(Date.now() + 120_000)
      })
    ).not.toThrow(/演示数据/);
  });
});
