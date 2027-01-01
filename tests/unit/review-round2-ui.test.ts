import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), 'utf8');

describe('第二轮审阅修复：界面与构建流程接线', () => {
  it('历史页与仓储层都禁止撤销期初结转和同步冲突校正单', () => {
    const history = read('src', 'pages', 'History.tsx');
    expect(history).toContain("op.id.startsWith('opening-op-') || op.id.startsWith('syncfix-op-')");
    expect(history).toContain('const systemProtected =');
    expect(history).toContain('&& !systemProtected');
    expect(history).toContain('系统结转或同步校正单不可撤销');
    const undo = read('src', 'db', 'repository', 'undo.ts');
    expect(undo).toContain("original.id.startsWith('syncfix-op-')");
    expect(undo).toContain('同步冲突校正单');
  });

  it('压缩前备份固定 cutoff 并持有快照签名，导出后仅在数据未变化时压缩', () => {
    const card = read('src', 'components', 'DataCapacityCard.tsx');
    const cutoffIndex = card.indexOf('const cutoffAt = new Date(Date.now() - retentionMs).toISOString()');
    const snapshotIndex = card.indexOf('await repo.runExclusive(() => repo.loadSyncData())');
    const signatureIndex = card.indexOf('const expectedSnapshotSignature = syncDataContentSignature(snapshot)');
    const downloadIndex = card.indexOf('await downloadJsonFile(');
    const compactIndex = card.indexOf('expectedSnapshotSignature', downloadIndex);
    expect(cutoffIndex).toBeGreaterThan(-1);
    expect(snapshotIndex).toBeGreaterThan(cutoffIndex);
    expect(signatureIndex).toBeGreaterThan(snapshotIndex);
    expect(downloadIndex).toBeGreaterThan(signatureIndex);
    expect(compactIndex).toBeGreaterThan(downloadIndex);
    expect(card).toContain('repo.compactHistory({');
  });

});
