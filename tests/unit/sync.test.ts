import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitFileInfo, GitPutFileResponse, GitRepoInfo } from '@shared/contracts';
import type { DeviceInfo, Item, Movement, SyncData } from '@/types';
import { createDb, type LanStockDB } from '@/db/db';
import { createRepository, type InventoryRepository } from '@/db/repository';
import { AsyncMutex } from '@/lib/lock';
import { HlcClock, parseHlc } from '@/lib/sync/hlc';
import {
  decodeSyncEnvelope,
  encodeSyncData,
  parseSyncEnvelope,
  SyncCryptoError,
  validateEncryptedEnvelope,
  validateSyncCryptoParams,
  validateSyncData
} from '@/lib/sync/crypto';
import { emptySyncData, mergeSyncData, replayStockCost } from '@/lib/sync/merge';
import { runSync, type GitSyncClient } from '@/lib/sync/engine';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';
import { computeDataSignature } from '@/lib/sync/signature';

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
  const db = createDb(`lanstock-sync-test-${Date.now()}-${++seq}`);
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
  getCalls = 0;
  putCalls = 0;
  beforePut?: (args: Parameters<GitSyncClient['putFile']>[0]) => Promise<void> | void;
  lastPutArgs?: Parameters<GitSyncClient['putFile']>[0];

  async getFile(): Promise<GitFileInfo> {
    this.getCalls++;
    return {
      exists: this.exists,
      content: this.exists ? this.content : null,
      version: this.exists ? String(this.version) : null,
      revision: this.exists ? String(this.version) : null
    };
  }

  async putFile(args: Parameters<GitSyncClient['putFile']>[0]): Promise<GitPutFileResponse> {
    this.putCalls++;
    this.lastPutArgs = args;
    if (this.beforePut) await this.beforePut(args);
    const currentVersion = this.exists ? String(this.version) : null;
    if (currentVersion !== (args.version ?? null)) {
      throw Object.assign(new Error('远端已被更新'), { code: 'CONFLICT', status: 409 });
    }
    this.exists = true;
    this.content = Buffer.from(args.contentBase64, 'base64').toString('utf8');
    this.version++;
    return { version: String(this.version), revision: String(this.version), commit: `commit-${this.version}` };
  }

  /** 模拟另一台设备直接向远端写入（绕过当前客户端的版本）。 */
  async inject(content: string): Promise<void> {
    this.exists = true;
    this.content = content;
    this.version++;
  }
}

async function syncRepo(
  repo: InventoryRepository,
  git: GitSyncClient,
  opts: { encryption: boolean; passphrase: string; device?: DeviceInfo; now?: () => Date }
) {
  const device = opts.device ?? (await repo.getDeviceInfo());
  return runSync(
    { repo: repoInfo, token: 'fake-token', encryption: opts.encryption, passphrase: opts.passphrase },
    {
      git,
      withLock: (fn) => repo.runExclusive(fn),
      loadLocal: () => repo.loadSyncData(),
      applyMerged: (data) => repo.applyMergedUnlocked(data),
      device,
      now: opts.now
    }
  );
}

const itemBase = (over: Partial<Item> & Pick<Item, 'id'>): Item => ({
  lcscCode: 'C8734', mpn: 'STM32F103C8T6', brand: 'ST', pkg: 'LQFP-48', category: '集成电路',
  description: '', params: {}, datasheetUrl: '', productUrl: '', imageUrl: '', supplier: '立创商城',
  location: 'A-01', batch: '', stock: 0, minStock: 0, unitCost: 0, moq: 0, notes: '',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deletedAt: null, lww: '0000000000001:000000:dev-a',
  ...over
});

const movementBase = (over: Partial<Movement> & Pick<Movement, 'id' | 'itemId' | 'delta' | 'operationId'>): Movement => ({
  itemLabel: 'STM32F103C8T6 · C8734',
  itemMeta: { mpn: 'STM32F103C8T6', lcscCode: 'C8734', pkg: 'LQFP-48', location: 'A-01', batch: '' },
  type: 'in',
  unitCost: 10,
  project: '',
  createdAt: '2026-01-01T00:00:00.000Z',
  actor: '我',
  note: '',
  source: 'manual',
  ...over
});

describe('HLC 混合逻辑时钟', () => {
  it('生成字典序单调的 HLC，并在观察远端后继续保持单调', () => {
    const a = new HlcClock('device-a');
    const t1 = a.tick(1000);
    const t2 = a.tick(1000);
    const t3 = a.tick(2000);
    expect(t1 < t2).toBe(true);
    expect(t2 < t3).toBe(true);
    expect(parseHlc(t3)).toMatchObject({ physical: 2000, deviceId: 'device-a' });

    const b = new HlcClock('device-b');
    const remoteFuture = b.tick(999999);
    a.observe(remoteFuture);
    const afterObserve = a.tick(3000);
    expect(afterObserve > remoteFuture).toBe(true);
    expect(parseHlc(afterObserve)?.physical).toBe(999999);
    expect(afterObserve.endsWith(':device-a')).toBe(true);
  });
});

describe('同步信封加解密', () => {
  const sample = (): SyncData => ({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    items: [itemBase({ id: 'i1', stock: 10, unitCost: 5 })],
    movements: [movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 5 })],
    operations: [{ id: 'o1', kind: 'inbound', method: 'manual', title: '手动入库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' }],
    devices: [{ id: 'dev-a', name: 'A', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }]
  });

  it('AES-GCM 加密往返；错误口令报错；明文模式可用', async () => {
    const data = sample();
    const enc = await encodeSyncData(data, { encrypted: true, passphrase: 'correct horse battery staple', deviceId: 'dev-a', updatedAt: '2026-01-02T00:00:00.000Z' });
    expect(enc.encrypted).toBe(true);
    const text = JSON.stringify(enc);
    expect(text).not.toContain('STM32F103C8T6');
    const parsed = parseSyncEnvelope(text);
    const dec = await decodeSyncEnvelope(parsed, 'correct horse battery staple');
    expect(dec).toEqual(data);
    await expect(decodeSyncEnvelope(parsed, 'wrong passphrase')).rejects.toMatchObject({ code: 'WRONG_PASSPHRASE' });
    await expect(decodeSyncEnvelope(parsed, '')).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });

    const plain = await encodeSyncData(data, { encrypted: false, deviceId: 'dev-a' });
    expect(plain.encrypted).toBe(false);
    expect(await decodeSyncEnvelope(plain)).toEqual(data);
  });

  it('拒绝损坏或非 LanStock 的同步文件', async () => {
    expect(() => parseSyncEnvelope('not-json')).toThrow(SyncCryptoError);
    expect(() => parseSyncEnvelope('{"foo":1}')).toThrow(/不是 LanStock 同步数据/);
    await expect(decodeSyncEnvelope({ ...(await encodeSyncData(sample(), { encrypted: false, deviceId: 'd' })) } as never)).resolves.toBeTruthy();
    await expect(
      decodeSyncEnvelope({ schemaVersion: 99 } as unknown as Parameters<typeof decodeSyncEnvelope>[0], 'x')
    ).rejects.toThrow();
  });

  it('H-4 加密信封参数合法边界：正常加密结果可通过同一套校验', async () => {
    const enc = await encodeSyncData(sample(), {
      encrypted: true,
      passphrase: 'correct horse battery staple',
      deviceId: 'dev-a'
    });
    expect(enc.encrypted).toBe(true);
    if (!enc.encrypted) return;
    expect(enc.kdf).toMatchObject({ name: 'PBKDF2', hash: 'SHA-256', iterations: 310_000 });
    expect(enc.cipher).toMatchObject({ name: 'AES-GCM', tagLength: 128 });
    expect(() => validateEncryptedEnvelope(enc)).not.toThrow();
    expect(() => validateSyncCryptoParams(enc.kdf, enc.cipher)).not.toThrow();
    expect(() => parseSyncEnvelope(JSON.stringify(enc))).not.toThrow();
  });

  it('H-4 解密前拒绝非法迭代次数、算法、标签长度、盐值与 IV，且不触发 deriveKey/decrypt', async () => {
    const enc = await encodeSyncData(sample(), {
      encrypted: true,
      passphrase: 'correct horse battery staple',
      deviceId: 'dev-a'
    });
    if (!enc.encrypted) throw new Error('预期加密信封');
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
    const make = (patch: { kdf?: Record<string, unknown>; cipher?: Record<string, unknown> }): typeof enc =>
      ({
        ...enc,
        kdf: { ...enc.kdf, ...(patch.kdf ?? {}) },
        cipher: { ...enc.cipher, ...(patch.cipher ?? {}) }
      }) as typeof enc;

    const badEnvelopes: Array<[string, typeof enc]> = [
      ['iterations 超过上限', make({ kdf: { iterations: 1_000_001 } })],
      ['iterations 为极大值', make({ kdf: { iterations: 1_000_000_000 } })],
      ['iterations 低于下限', make({ kdf: { iterations: 99_999 } })],
      ['iterations 非整数', make({ kdf: { iterations: 310_000.5 } })],
      ['iterations 为字符串', make({ kdf: { iterations: '310000' } })],
      ['kdf.name 错误', make({ kdf: { name: 'scrypt' } })],
      ['kdf.hash 错误', make({ kdf: { hash: 'SHA-1' } })],
      ['cipher.name 错误', make({ cipher: { name: 'AES-CBC' } })],
      ['tagLength 错误', make({ cipher: { tagLength: 96 } })],
      ['tagLength 缺省', make({ cipher: { tagLength: undefined } })],
      ['salt 长度不足 16 字节', make({ kdf: { salt: b64(new Uint8Array(15)) } })],
      ['iv 长度不足 12 字节', make({ cipher: { iv: b64(new Uint8Array(11)) } })],
      ['iv 长度超过 12 字节', make({ cipher: { iv: b64(new Uint8Array(13)) } })]
    ];

    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveKey');
    const decryptSpy = vi.spyOn(crypto.subtle, 'decrypt');
    try {
      for (const [label, envelope] of badEnvelopes) {
        expect(() => validateEncryptedEnvelope(envelope), label).toThrow(SyncCryptoError);
        expect(() => validateSyncCryptoParams(envelope.kdf, envelope.cipher), label).toThrow(SyncCryptoError);
        expect(() => parseSyncEnvelope(JSON.stringify(envelope)), label).toThrow(SyncCryptoError);
        await expect(
          decodeSyncEnvelope(envelope as unknown as Parameters<typeof decodeSyncEnvelope>[0], 'correct horse battery staple'),
          label
        ).rejects.toMatchObject({ code: 'INVALID_ENVELOPE' });
      }
      expect(deriveSpy).not.toHaveBeenCalled();
      expect(decryptSpy).not.toHaveBeenCalled();
    } finally {
      deriveSpy.mockRestore();
      decryptSpy.mockRestore();
    }
  });

  it('H-4 边界内的合法参数可以进入解密阶段（迭代次数 100k/1M、salt >= 16 字节）', async () => {
    const enc = await encodeSyncData(sample(), {
      encrypted: true,
      passphrase: 'correct horse battery staple',
      deviceId: 'dev-a'
    });
    if (!enc.encrypted) throw new Error('预期加密信封');
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
    const withParams = (kdf: Record<string, unknown> = {}, cipher: Record<string, unknown> = {}) =>
      ({ ...enc, kdf: { ...enc.kdf, ...kdf }, cipher: { ...enc.cipher, ...cipher } }) as typeof enc;

    for (const iterations of [100_000, 1_000_000]) {
      const tampered = withParams({ iterations });
      expect(() => validateEncryptedEnvelope(tampered)).not.toThrow();
      // 参数通过校验后才会真正派生密钥；迭代次数被改动导致派生密钥不同。
      await expect(
        decodeSyncEnvelope(tampered as unknown as Parameters<typeof decodeSyncEnvelope>[0], 'correct horse battery staple')
      ).rejects.toMatchObject({ code: 'WRONG_PASSPHRASE' });
    }

    const longerSalt = withParams({ salt: b64(new Uint8Array(24)) });
    expect(() => validateEncryptedEnvelope(longerSalt)).not.toThrow();
    await expect(
      decodeSyncEnvelope(longerSalt as unknown as Parameters<typeof decodeSyncEnvelope>[0], 'correct horse battery staple')
    ).rejects.toMatchObject({ code: 'WRONG_PASSPHRASE' });
  });
});

describe('同步数据 / 备份数据结构校验（M-4 / R02 前提）', () => {
  const validData = (): SyncData => ({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    items: [itemBase({ id: 'i1', stock: 10, unitCost: 5 })],
    movements: [movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 5 })],
    operations: [
      {
        id: 'o1',
        kind: 'inbound',
        method: 'manual',
        title: '手动入库',
        ref: '',
        project: '',
        actor: '我',
        note: '',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ],
    devices: [{ id: 'dev-a', name: 'A', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }]
  });

  it('合法同步数据（含未出现的可选字段）可以通过校验', () => {
    const data = validData();
    expect(() => validateSyncData(data)).not.toThrow();
    // 旧版本数据可能没有后来新增的可选字段；空链接、带引号/空白的 http(s) 链接也应兼容
    const legacy = validData();
    delete (legacy.items[0] as Partial<Item>).deletedAt;
    delete (legacy.items[0] as Partial<Item>).iconMode;
    legacy.items[0].datasheetUrl = '  <https://example.com/ds.pdf>  ';
    legacy.items[0].productUrl = '';
    legacy.items[0].imageUrl = 'HTTPS://example.com/img.jpg';
    expect(() => validateSyncData(legacy)).not.toThrow();
  });

  it('R02 前提：缺少或非法 updatedAt/createdAt/lww 的物料被拒绝', () => {
    const missingUpdatedAt = validData();
    delete (missingUpdatedAt.items[0] as Partial<Item>).updatedAt;
    expect(() => validateSyncData(missingUpdatedAt)).toThrow(SyncCryptoError);
    expect(() => validateSyncData(missingUpdatedAt)).toThrow(/updatedAt/);

    const missingCreatedAt = validData();
    delete (missingCreatedAt.items[0] as Partial<Item>).createdAt;
    expect(() => validateSyncData(missingCreatedAt)).toThrow(/createdAt/);

    const badTime = validData();
    badTime.items[0].updatedAt = 'not-a-date';
    expect(() => validateSyncData(badTime)).toThrow(/updatedAt/);

    const numericTime = validData();
    (numericTime.items[0] as unknown as { updatedAt: number }).updatedAt = 123;
    expect(() => validateSyncData(numericTime)).toThrow(/updatedAt/);

    const missingLww = validData();
    delete (missingLww.items[0] as Partial<Item>).lww;
    expect(() => validateSyncData(missingLww)).toThrow(/lww/);

    const nonStringLww = validData();
    (nonStringLww.items[0] as unknown as { lww: number }).lww = 42;
    expect(() => validateSyncData(nonStringLww)).toThrow(/lww/);
  });

  it('R02 前提：流水/单据/设备缺少时间字段或必填 ID 被拒绝', () => {
    const badMovement = validData();
    delete (badMovement.movements[0] as unknown as Record<string, unknown>).createdAt;
    expect(() => validateSyncData(badMovement)).toThrow(/createdAt/);

    const badOperation = validData();
    delete (badOperation.operations[0] as unknown as Record<string, unknown>).createdAt;
    expect(() => validateSyncData(badOperation)).toThrow(/createdAt/);

    const badDevice = validData();
    delete (badDevice.devices[0] as unknown as Record<string, unknown>).lastSeenAt;
    expect(() => validateSyncData(badDevice)).toThrow(/lastSeenAt/);

    const emptyId = validData();
    emptyId.items[0].id = '';
    expect(() => validateSyncData(emptyId)).toThrow(/items\[0\]\.id/);

    const missingItemMeta = validData();
    delete (missingItemMeta.movements[0] as unknown as Record<string, unknown>).itemMeta;
    expect(() => validateSyncData(missingItemMeta)).toThrow(/itemMeta/);

    const badType = validData();
    (badType.movements[0] as unknown as { type: string }).type = 'transfer';
    expect(() => validateSyncData(badType)).toThrow(/type/);
  });

  it('数值字段必须有限合理（拒绝 NaN/Infinity/负数/非数字与异常大数）', () => {
    for (const stock of [Number.NaN, Number.POSITIVE_INFINITY, -1, '10', 1e15]) {
      const data = validData();
      (data.items[0] as unknown as { stock: unknown }).stock = stock;
      expect(() => validateSyncData(data), String(stock)).toThrow(SyncCryptoError);
    }
    for (const cost of [Number.NaN, -0.01, 1e15]) {
      const data = validData();
      (data.items[0] as unknown as { unitCost: unknown }).unitCost = cost;
      expect(() => validateSyncData(data), String(cost)).toThrow(/unitCost/);
    }
    const badDelta = validData();
    (badDelta.movements[0] as unknown as { delta: unknown }).delta = Number.NaN;
    expect(() => validateSyncData(badDelta)).toThrow(/delta/);
    const badMovementCost = validData();
    (badMovementCost.movements[0] as unknown as { unitCost: unknown }).unitCost = -1;
    expect(() => validateSyncData(badMovementCost)).toThrow(/unitCost/);
  });

  it('拒绝 javascript:/data: 等不安全链接，空链接与 http(s) 合法', () => {
    const unsafe = [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '/api/local-image',
      'ftp://example.com/file.pdf'
    ];
    for (const key of ['datasheetUrl', 'productUrl', 'imageUrl'] as const) {
      for (const value of unsafe) {
        const data = validData();
        data.items[0][key] = value;
        expect(() => validateSyncData(data), `${key}=${value}`).toThrow(/只允许 http:\/\/ 或 https:\/\/ 链接/);
      }
      for (const value of ['', '   ', 'https://example.com/a', 'http://example.com/b']) {
        const data = validData();
        data.items[0][key] = value;
        expect(() => validateSyncData(data), `${key}=${value}`).not.toThrow();
      }
      const nonString = validData();
      (nonString.items[0] as unknown as Record<string, unknown>)[key] = 123;
      expect(() => validateSyncData(nonString), `${key}=number`).toThrow(/必须为字符串链接/);
    }
  });

  it('manifest 层校验：版本/数组/非对象与明文信封中的非法数据被拒绝', () => {
    expect(() => validateSyncData(null)).toThrow(SyncCryptoError);
    expect(() => validateSyncData([])).toThrow(SyncCryptoError);
    const wrongVersion = validData() as unknown as Record<string, unknown>;
    wrongVersion.schemaVersion = 2;
    expect(() => validateSyncData(wrongVersion)).toThrow(/版本不兼容/);
    const missingArrays = validData() as unknown as Record<string, unknown>;
    delete missingArrays.movements;
    expect(() => validateSyncData(missingArrays)).toThrow(/缺少必要的库存、流水或单据列表/);

    const badEnvelope = {
      format: 'lanstock-sync',
      version: 1,
      encrypted: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
      deviceId: 'dev-a',
      data: (() => {
        const data = validData();
        delete (data.items[0] as Partial<Item>).updatedAt;
        return data;
      })()
    };
    expect(() => parseSyncEnvelope(JSON.stringify(badEnvelope))).toThrow(SyncCryptoError);
    expect(() => parseSyncEnvelope(JSON.stringify(badEnvelope))).toThrow(/updatedAt/);
  });
});

describe('合并算法', () => {
  it('流水与单据取并集；物料元数据按 HLC LWW；库存由流水重算', () => {
    const local: SyncData = {
      ...emptySyncData('2026-01-02T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', stock: 0, notes: '本地较新', lww: '0000000000002:000000:dev-a', unitCost: 99 })],
      movements: [movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 10 })],
      operations: [{ id: 'o1', kind: 'inbound', method: 'manual', title: '入库1', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' }]
    };
    const remote: SyncData = {
      ...emptySyncData('2026-01-03T00:00:00.000Z'),
      items: [
        itemBase({ id: 'i1', notes: '远端较旧', lww: '0000000000001:000000:dev-b' }),
        // i2 必须是不同自然键（物料 × 库位 × 批次）；否则按自然键归并策略会被合并进 i1。
        itemBase({
          id: 'i2',
          lcscCode: 'C9999',
          mpn: 'NE555',
          location: 'B-02',
          batch: '',
          lww: '0000000000001:000000:dev-b'
        })
      ],
      movements: [
        movementBase({ id: 'm1', itemId: 'i1', delta: 10, operationId: 'o1', unitCost: 10 }),
        movementBase({ id: 'm2', itemId: 'i1', delta: -4, unitCost: 10, type: 'out', operationId: 'o2', createdAt: '2026-01-01T01:00:00.000Z' })
      ],
      operations: [
        { id: 'o1', kind: 'inbound', method: 'manual', title: '入库1', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'o2', kind: 'outbound', method: 'quick', title: '出库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T01:00:00.000Z' }
      ]
    };
    const { merged, stats } = mergeSyncData(local, remote);
    expect(merged.items.find((i) => i.id === 'i1')).toMatchObject({ notes: '本地较新', stock: 6, unitCost: 10 });
    expect(merged.items.find((i) => i.id === 'i2')).toBeTruthy();
    expect(merged.movements.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(merged.operations.map((o) => o.id)).toEqual(['o1', 'o2']);
    expect(stats.movementsAdded).toBe(1);
    expect(stats.operationsAdded).toBe(1);
    expect(stats.itemsAdded).toBe(1);
    expect(stats.itemsKeptLocal).toBe(1);
    expect(stats.corrections).toBe(0);
  });

  it('并发出库导致负库存时生成确定性校正，双方独立合并结果一致且幂等', () => {
    const mk = (dev: string, moveId: string, opId: string): SyncData => ({
      ...emptySyncData('2026-01-04T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', lww: '0000000000001:000000:dev-a', unitCost: 10 })],
      movements: [
        movementBase({ id: 'in-1', itemId: 'i1', delta: 10, operationId: 'in-op', unitCost: 10 }),
        movementBase({ id: moveId, itemId: 'i1', delta: -8, operationId: opId, type: 'out', unitCost: 10, createdAt: `2026-01-01T0${dev === 'a' ? '1' : '2'}:00:00.000Z` })
      ],
      operations: [
        { id: 'in-op', kind: 'inbound', method: 'manual', title: '入库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: opId, kind: 'outbound', method: 'quick', title: `出库-${dev}`, ref: '', project: '', actor: '我', note: '', createdAt: `2026-01-01T0${dev === 'a' ? '1' : '2'}:00:00.000Z` }
      ]
    });
    const a = mk('a', 'out-a', 'op-a');
    const b = mk('b', 'out-b', 'op-b');
    const ab = mergeSyncData(a, b);
    const ba = mergeSyncData(b, a);
    expect(ab.merged.items[0].stock).toBe(0);
    expect(ab.stats.corrections).toBe(1);
    const fixes = ab.merged.movements.filter((m) => m.id.startsWith('syncfix-mv-'));
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ delta: 6, type: 'adjust', source: 'system', unitCost: 10 });
    expect(ba.merged.movements.map((m) => m.id).sort()).toEqual(ab.merged.movements.map((m) => m.id).sort());
    expect(ba.merged.operations.map((o) => o.id).sort()).toEqual(ab.merged.operations.map((o) => o.id).sort());
    // 再次合并已含校正的数据不会重复校正
    const again = mergeSyncData(ab.merged, ab.merged);
    expect(again.stats.corrections).toBe(0);
    expect(again.merged.items[0].stock).toBe(0);
    expect(again.merged.movements.filter((m) => m.id.startsWith('syncfix-mv-'))).toHaveLength(1);
    expect(replayStockCost(ab.merged.movements).stock).toBe(0);
  });

  it('syncfix 校正按最新并集重算：后续入库补足负库存后校正消失，三端合并满足结合律', () => {
    const mkOut = (): SyncData => ({
      ...emptySyncData('2026-01-04T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', unitCost: 10 })],
      movements: [
        movementBase({ id: 'mv-out', itemId: 'i1', delta: -5, operationId: 'op-out', type: 'out', unitCost: 10 })
      ],
      operations: [
        { id: 'op-out', kind: 'outbound', method: 'quick', title: '出库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T01:00:00.000Z' }
      ]
    });
    const empty = emptySyncData('2026-01-04T00:00:00.000Z');
    const mkIn = (): SyncData => ({
      ...emptySyncData('2026-01-04T00:00:00.000Z'),
      items: [itemBase({ id: 'i1', unitCost: 10 })],
      movements: [
        movementBase({ id: 'mv-in', itemId: 'i1', delta: 10, operationId: 'op-in', unitCost: 10 })
      ],
      operations: [
        { id: 'op-in', kind: 'inbound', method: 'manual', title: '入库', ref: '', project: '', actor: '我', note: '', createdAt: '2026-01-01T00:00:00.000Z' }
      ]
    });
    const out = mkOut();
    const inbound = mkIn();
    const corrected = mergeSyncData(out, empty);
    expect(corrected.stats.corrections).toBe(1);
    expect(corrected.merged.items.find((item) => item.id === 'i1')?.stock).toBe(0);
    expect(corrected.merged.movements.filter((m) => m.id.startsWith('syncfix-mv-'))).toHaveLength(1);

    // 另一台设备随后同步到 +10 的真实入库：旧校正必须先移除，否则最终库存会多出 5。
    const settled = mergeSyncData(corrected.merged, inbound);
    expect(settled.stats.corrections).toBe(0);
    expect(settled.merged.items.find((item) => item.id === 'i1')?.stock).toBe(5);
    expect(settled.merged.movements.some((m) => m.id.startsWith('syncfix-'))).toBe(false);
    expect(settled.merged.operations.some((o) => o.id.startsWith('syncfix-'))).toBe(false);

    // 旧设备仍携带已含校正的快照或只携带原出库快照，反复合并都不会复活旧校正。
    const withStaleFix = mergeSyncData(settled.merged, corrected.merged);
    const withOriginalOut = mergeSyncData(settled.merged, out);
    for (const result of [withStaleFix, withOriginalOut]) {
      expect(result.merged.items.find((item) => item.id === 'i1')?.stock).toBe(5);
      expect(result.merged.movements.some((m) => m.id.startsWith('syncfix-'))).toBe(false);
    }

    // (out ⊕ empty) ⊕ inbound 与 out ⊕ (empty ⊕ inbound) 的账务内容一致。
    const left = mergeSyncData(mergeSyncData(out, empty).merged, inbound).merged;
    const right = mergeSyncData(out, mergeSyncData(empty, inbound).merged).merged;
    for (const merged of [left, right]) {
      expect(merged.movements.map((m) => m.id).sort()).toEqual(['mv-in', 'mv-out']);
      expect(merged.operations.map((o) => o.id).sort()).toEqual(['op-in', 'op-out']);
      expect(merged.items.find((item) => item.id === 'i1')?.stock).toBe(5);
    }
  });

  it('同步剥离 syncfix 时一并移除指向它的历史冲正单与冲正流水，避免悬空引用与库存流失', () => {
    const item = itemBase({ id: 'i1', stock: 0, unitCost: 10 });
    const syncfixOp = {
      id: 'syncfix-op-test',
      kind: 'adjust' as const,
      method: 'system' as const,
      title: '同步冲突校正',
      ref: '',
      project: '',
      actor: '系统',
      note: '',
      createdAt: '2026-01-01T02:00:00.000Z'
    };
    const syncfixMv = movementBase({
      id: 'syncfix-mv-test',
      itemId: 'i1',
      delta: 5,
      operationId: syncfixOp.id,
      type: 'adjust',
      source: 'system',
      unitCost: 10,
      createdAt: '2026-01-01T02:00:00.000Z'
    });
    const undoOp = {
      id: 'undo-op-syncfix',
      kind: 'reversal' as const,
      method: 'undo' as const,
      title: '撤销同步冲突校正',
      ref: '',
      project: '',
      actor: '我',
      note: '',
      createdAt: '2026-01-01T03:00:00.000Z',
      reversesOperationId: syncfixOp.id
    };
    const undoMv = movementBase({
      id: 'undo-mv-syncfix',
      itemId: 'i1',
      delta: -5,
      operationId: undoOp.id,
      type: 'out',
      source: 'system',
      unitCost: 10,
      isReversal: true,
      reversesOperationId: syncfixOp.id,
      createdAt: '2026-01-01T03:00:00.000Z'
    });
    const full = {
      ...emptySyncData('2026-01-01T04:00:00.000Z'),
      items: [item],
      movements: [syncfixMv, undoMv],
      operations: [syncfixOp, undoOp]
    };
    const undoOnly = {
      ...emptySyncData('2026-01-01T04:00:00.000Z'),
      items: [item],
      movements: [undoMv],
      operations: [undoOp]
    };
    for (const snapshot of [full, undoOnly]) {
      const merged = mergeSyncData(snapshot, emptySyncData('2026-01-01T05:00:00.000Z')).merged;
      expect(merged.movements).toEqual([]);
      expect(merged.operations).toEqual([]);
      expect(merged.items.find((row) => row.id === 'i1')?.stock).toBe(0);
      expect(() => validateSyncData(merged)).not.toThrow();
    }
  });
});

describe('同步引擎（模拟 Git 远端）', () => {
  it('首次同步初始化远端；第二台设备拉取；双向同步后两端一致', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const b = await makeRepo();
    const baseTime = new Date('2026-03-01T08:00:00.000Z');

    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], {
      method: 'manual', actor: 'A', createdAt: baseTime.toISOString()
    });
    const first = await syncRepo(a, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:01:00.000Z') });
    expect(first.remoteExisted).toBe(false);
    expect(first.pushed).toBe(true);
    expect(first.pending).toBe(false);
    expect(git.exists).toBe(true);
    // 远端内容已加密，不含明文型号
    expect(git.content).not.toContain('STM32F103C8T6');
    expect(git.content).toContain('"encrypted":true');
    // 提交身份使用当前设备名，邮箱由设备 ID 稳定派生，不暴露真实邮箱。
    const deviceA = await a.getDeviceInfo();
    expect(git.lastPutArgs?.identity).toEqual(gitCommitIdentityForDevice(deviceA));
    expect(git.lastPutArgs?.identity?.name).toBe(deviceA.name);
    expect(git.lastPutArgs?.identity?.email).toBe(`lanstock+${deviceA.id}@lanstock.local`);
    expect(git.lastPutArgs?.message).toContain(deviceA.name);

    const bState0 = await b.loadSyncData();
    expect(bState0.items).toHaveLength(0);
    const pull = await syncRepo(b, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:02:00.000Z') });
    expect(pull.remoteExisted).toBe(true);
    expect(pull.stats.itemsAdded).toBe(1);
    const bItems = (await b.loadAll()).items;
    expect(bItems[0]).toMatchObject({ lcscCode: 'C8734', stock: 10, unitCost: 10 });

    // B 出库 4，A 离线再入库 5 @ 20
    const bItem = bItems[0];
    await b.outbound([{ id: 'x', preferredItemId: bItem.id, qty: 4 }], { method: 'quick', actor: 'B', project: '离线项目' });
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 5, unitCost: 20, location: 'A-01' }], {
      method: 'manual', actor: 'A'
    });
    const aSync = await syncRepo(a, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:03:00.000Z') });
    expect(aSync.pushed).toBe(true);
    const bSync = await syncRepo(b, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:04:00.000Z') });
    expect(bSync.pushed).toBe(true);
    const aSync2 = await syncRepo(a, git, { encryption: true, passphrase: 'sync-pass-123', now: () => new Date('2026-03-01T08:05:00.000Z') });
    expect(aSync2.pushed).toBe(true);

    const sa = await a.loadSyncData();
    const sb = await b.loadSyncData();
    const business = (s: SyncData) => ({
      items: s.items.map((i) => ({ id: i.id, stock: i.stock, unitCost: i.unitCost, notes: i.notes, updatedAt: i.updatedAt })).sort((x, y) => x.id.localeCompare(y.id)),
      movements: s.movements.map((m) => ({ id: m.id, itemId: m.itemId, delta: m.delta, type: m.type, unitCost: m.unitCost, operationId: m.operationId })).sort((x, y) => x.id.localeCompare(y.id)),
      operations: s.operations.map((o) => ({ id: o.id, kind: o.kind, method: o.method, title: o.title })).sort((x, y) => x.id.localeCompare(y.id))
    });
    expect(business(sa)).toEqual(business(sb));
    const item = sa.items[0];
    expect(item.stock).toBe(11);
    // 重放口径：B 离线出库 4 件时记录成本 10 元（当时 B 只知道 10 元/件）；
    // 合并后总入库成本 200 元、已出库成本 40 元，剩余 11 件对应 160 元 -> 14.545455
    expect(item.unitCost).toBeCloseTo(160 / 11, 5);
    expect(sa.devices.length).toBe(2);
    expect(sa.movements.filter((m) => m.isReversal).length).toBe(0);
  });

  it('同步口令错误时拒绝拉取，且不覆盖远端文件', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const wrong = await makeRepo();
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 2, unitCost: 1, location: 'A-01' }], { method: 'manual', actor: 'A' });
    await syncRepo(a, git, { encryption: true, passphrase: 'right-pass-123' });
    const original = git.content;
    await expect(syncRepo(wrong, git, { encryption: true, passphrase: 'wrong-pass-999' })).rejects.toMatchObject({ code: 'WRONG_PASSPHRASE' });
    expect(git.content).toBe(original);
    expect((await wrong.loadSyncData()).items).toHaveLength(0);
  });

  it('远端在提交前被其他设备更新时自动重读重试并保留双方数据', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const otherDbRepo = await makeRepo();
    // 先由 A 初始化
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], { method: 'manual', actor: 'A' });
    await syncRepo(a, git, { encryption: false, passphrase: '' });

    // 另一台设备（直接用 repository 造数据）创建它自己的远端快照（含另一条物料）
    await otherDbRepo.inbound([{ lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', qty: 100, unitCost: 0.01, location: 'B-01' }], { method: 'manual', actor: 'B' });
    const otherSnapshot = await otherDbRepo.loadSyncData();
    const otherGit = new FakeGit();
    await syncRepo(otherDbRepo, otherGit, { encryption: false, passphrase: '' });

    // A 本地在离线期间也新增一条物料
    await a.inbound([{ lcscCode: 'C11111', mpn: 'OFFLINE-PART-A', qty: 3, unitCost: 5, location: 'A-02' }], { method: 'manual', actor: 'A' });

    let injected = false;
    git.beforePut = async () => {
      if (injected) return;
      injected = true;
      await git.inject(otherGit.content);
    };
    git.getCalls = 0;
    git.putCalls = 0;
    const result = await syncRepo(a, git, { encryption: false, passphrase: '' });
    expect(git.getCalls).toBe(2);
    expect(git.putCalls).toBe(2);
    expect(result.stats.itemsAdded).toBeGreaterThanOrEqual(1);
    expect(result.remoteExisted).toBe(true);
    const env = parseSyncEnvelope(git.content);
    expect(env.encrypted).toBe(false);
    if (!env.encrypted) {
      const codes = env.data.items.map((i) => i.lcscCode).sort();
      expect(codes).toEqual(['C11111', 'C25804', 'C8734']);
    }
    expect(otherSnapshot.items.length).toBeGreaterThan(0);
  });

  it('同一仓库多设备使用明文模式也能合并（兼容未加密仓库）', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const b = await makeRepo();
    await b.inbound([{ lcscCode: 'C25804', mpn: 'CL10B104KB8NNNC', qty: 50, unitCost: 0.01, location: 'A-01' }], { method: 'manual', actor: 'B' });
    await syncRepo(b, git, { encryption: false, passphrase: '' });
    const r = await syncRepo(a, git, { encryption: false, passphrase: '' });
    expect(r.pushed).toBe(true);
    expect((await a.loadAll()).items[0].stock).toBe(50);
  });

  it('R08 上传等待期间本机入库：上传完成后自动再次合并上传，最终远端包含新数据', async () => {
    const git = new FakeGit();
    const repo = await makeRepo();
    await repo.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 1, unitCost: 10, location: 'A-01' }], {
      method: 'manual',
      actor: 'A'
    });

    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putStarted!: () => void;
    const putStartedPromise = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    let firstPut = true;
    git.beforePut = async () => {
      if (!firstPut) return;
      firstPut = false;
      putStarted();
      await putGate;
    };

    const syncPromise = syncRepo(repo, git, { encryption: false, passphrase: '' });
    await putStartedPromise;
    // 上传等待期间入库 4 件（本机累计 5 件）
    await repo.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 4, unitCost: 10, location: 'A-01' }], {
      method: 'manual',
      actor: 'A'
    });
    releasePut();
    const result = await syncPromise;

    expect(result.pushed).toBe(true);
    expect(result.pending).toBe(false);
    expect(git.putCalls).toBe(2);
    expect(git.getCalls).toBe(2);
    const env = parseSyncEnvelope(git.content);
    expect(env.encrypted).toBe(false);
    if (!env.encrypted) {
      expect(env.data.items[0].stock).toBe(5);
      expect(env.data.movements.reduce((sum, m) => sum + m.delta, 0)).toBe(5);
    }
    const local = await repo.loadSyncData();
    expect(local.items[0].stock).toBe(5);
    expect(result.uploadedSignature).toBe(computeDataSignature(local.items, local.movements, local.operations));
  });

  it('R08 连续写入导致重试耗尽：返回 pending，且 uploadedSignature 仍是已上传的旧快照', async () => {
    const git = new FakeGit();
    const repo = await makeRepo();
    await repo.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 1, unitCost: 10, location: 'A-01' }], {
      method: 'manual',
      actor: 'A'
    });
    let writesDuringPut = 0;
    git.beforePut = async () => {
      writesDuringPut += 1;
      // 每次上传前本机都再入库 1 件，使本机始终领先于正在上传的快照
      await repo.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 1, unitCost: 10, location: 'A-01' }], {
        method: 'manual',
        actor: 'A'
      });
    };

    const result = await syncRepo(repo, git, { encryption: false, passphrase: '' });
    expect(result.pushed).toBe(true);
    expect(result.pending).toBe(true);
    expect(writesDuringPut).toBe(3);
    expect(git.putCalls).toBe(3);

    const local = await repo.loadSyncData();
    const localSig = computeDataSignature(local.items, local.movements, local.operations);
    const uploaded = parseSyncEnvelope(git.content);
    if (uploaded.encrypted) throw new Error('预期明文信封');
    const uploadedSig = computeDataSignature(uploaded.data.items, uploaded.data.movements, uploaded.data.operations);
    expect(local.items[0].stock).toBe(4);
    expect(uploaded.data.items[0].stock).toBe(3);
    // 界面基线必须是已上传快照的签名，而不是刷新后的最新本地签名
    expect(result.uploadedSignature).toBe(uploadedSig);
    expect(result.uploadedSignature).not.toBe(localSig);
  });

  it('推送失败不把合并生成的 syncfix 校正写入本地；之后成功同步才落盘', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const b = await makeRepo();
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], { method: 'manual', actor: 'A' });
    await syncRepo(a, git, { encryption: false, passphrase: '' });
    await syncRepo(b, git, { encryption: false, passphrase: '' });
    const aItem = (await a.loadAll()).items[0];
    const bItem = (await b.loadAll()).items[0];
    await a.outbound([{ id: 'a', preferredItemId: aItem.id, qty: 8 }], { method: 'quick', actor: 'A' });
    await syncRepo(a, git, { encryption: false, passphrase: '' });
    await b.outbound([{ id: 'b', preferredItemId: bItem.id, qty: 8 }], { method: 'quick', actor: 'B' });

    git.beforePut = () => { throw new Error('模拟网络中断'); };
    await expect(syncRepo(b, git, { encryption: false, passphrase: '' })).rejects.toThrow('模拟网络中断');
    const failed = await b.loadSyncData();
    expect(failed.items[0].stock).toBe(2);
    expect(failed.movements.some((m) => m.id.startsWith('syncfix-'))).toBe(false);
    expect(failed.operations.some((o) => o.id.startsWith('syncfix-'))).toBe(false);

    git.beforePut = undefined;
    const retried = await syncRepo(b, git, { encryption: false, passphrase: '' });
    expect(retried.pushed).toBe(true);
    const synced = await b.loadSyncData();
    expect(synced.items[0].stock).toBe(0);
    expect(synced.movements.filter((m) => m.id.startsWith('syncfix-mv-'))).toHaveLength(1);
  });

  it('409 重试先不落盘旧合并结果；重读后真实入库已补足余额，校正不会成为幽灵库存', async () => {
    const git = new FakeGit();
    const a = await makeRepo();
    const b = await makeRepo();
    const c = await makeRepo();
    await a.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], { method: 'manual', actor: 'A' });
    await syncRepo(a, git, { encryption: false, passphrase: '' });
    await syncRepo(b, git, { encryption: false, passphrase: '' });
    await syncRepo(c, git, { encryption: false, passphrase: '' });
    const aItem = (await a.loadAll()).items[0];
    const bItem = (await b.loadAll()).items[0];
    await a.outbound([{ id: 'a', preferredItemId: aItem.id, qty: 8 }], { method: 'quick', actor: 'A' });
    await syncRepo(a, git, { encryption: false, passphrase: '' });
    // C 拿到 stock=2 的远端后离线入库 10；B 同时离线出库 8。
    await syncRepo(c, git, { encryption: false, passphrase: '' });
    await c.inbound([{ lcscCode: 'C8734', mpn: 'STM32F103C8T6', qty: 10, unitCost: 10, location: 'A-01' }], { method: 'manual', actor: 'C' });
    await b.outbound([{ id: 'b', preferredItemId: bItem.id, qty: 8 }], { method: 'quick', actor: 'B' });

    let injected = false;
    git.putCalls = 0;
    git.getCalls = 0;
    git.beforePut = async () => {
      if (injected) return;
      injected = true;
      await syncRepo(c, git, { encryption: false, passphrase: '' });
    };
    const result = await syncRepo(b, git, { encryption: false, passphrase: '' });
    expect(injected).toBe(true);
    expect(git.putCalls).toBe(3); // B 的冲突提交 + C 的插入提交 + B 的重试提交
    expect(result.pushed).toBe(true);
    const local = await b.loadSyncData();
    // 并集：原始入库 10 - A 出库 8 - B 出库 8 + C 入库 10 = 4；中间态的 +6 校正不得落盘。
    expect(local.items[0].stock).toBe(4);
    expect(local.movements.some((m) => m.id.startsWith('syncfix-'))).toBe(false);
    expect(local.operations.some((o) => o.id.startsWith('syncfix-'))).toBe(false);
    const remote = parseSyncEnvelope(git.content);
    if (remote.encrypted) throw new Error('预期明文信封');
    expect(remote.data.items[0].stock).toBe(4);
  });
});
