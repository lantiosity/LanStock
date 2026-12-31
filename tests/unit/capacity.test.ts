import { describe, expect, it } from 'vitest';
import {
  assessDataCapacity,
  classifyDataScaleLevel,
  DATA_SCALE_RECOMMENDATIONS,
  estimateGitUploadBytes,
  estimateTeamUploadBytes,
  SYNC_JSON_BODY_LIMIT_BYTES,
  type DataCapacityInput
} from '@/lib/capacity';

const MiB = 1024 * 1024;

function input(overrides: Partial<DataCapacityInput> = {}): DataCapacityInput {
  return {
    items: [],
    movements: [],
    operations: [],
    devices: [],
    ...overrides
  };
}

describe('数据规模与同步容量评估', () => {
  it('空工作区处于建议范围内，并按加密 Git 模式保守估算本地上传体积', () => {
    const report = assessDataCapacity(input());
    expect(report.level).toBe('ok');
    expect(report.transport).toBe('local');
    expect(report.estimateTransport).toBe('git-encrypted');
    expect(report.rawSnapshotBytes).toBeGreaterThan(0);
    expect(report.uploadBytes).toBe(estimateGitUploadBytes(report.rawSnapshotBytes, true));
    expect(report.uploadLimitBytes).toBe(SYNC_JSON_BODY_LIMIT_BYTES);
  });

  it('根据当前同步方式选择对应的上传请求估算', () => {
    const plain = assessDataCapacity(
      input({ syncConfig: { token: 't', repo: 'r', encryption: false } })
    );
    expect(plain.transport).toBe('git-plain');
    expect(plain.estimateTransport).toBe('git-plain');
    expect(plain.uploadBytes).toBe(estimateGitUploadBytes(plain.rawSnapshotBytes, false));

    const encrypted = assessDataCapacity(
      input({ syncConfig: { token: 't', repo: 'r', encryption: true } })
    );
    expect(encrypted.transport).toBe('git-encrypted');
    expect(encrypted.uploadBytes).toBe(estimateGitUploadBytes(encrypted.rawSnapshotBytes, true));

    const team = assessDataCapacity(input({ serverStorage: { enabled: true } }));
    expect(team.transport).toBe('team');
    expect(team.estimateTransport).toBe('team');
    expect(team.uploadBytes).toBe(estimateTeamUploadBytes(team.rawSnapshotBytes));
    expect(team.uploadBytes).toBeLessThan(encrypted.uploadBytes);
  });

  it('Base64 与加密信封会显著放大上传请求体积', () => {
    const raw = 12 * MiB;
    expect(estimateGitUploadBytes(raw, false)).toBeGreaterThan(raw * 1.3);
    expect(estimateGitUploadBytes(raw, true)).toBeGreaterThan(raw * 1.7);
    // 约 12 MiB 未加密快照在加密 Git 同步下已超过 20 MiB 警戒线；约 15 MiB 会超过 25 MiB 硬上限。
    expect(estimateGitUploadBytes(12 * MiB, true)).toBeGreaterThan(20 * MiB);
    expect(estimateGitUploadBytes(12 * MiB, true)).toBeLessThan(25 * MiB);
    expect(estimateGitUploadBytes(15 * MiB, true)).toBeGreaterThan(25 * MiB);
    expect(estimateGitUploadBytes(19 * MiB, false)).toBeGreaterThan(25 * MiB);
    expect(estimateTeamUploadBytes(24 * MiB)).toBeLessThan(25 * MiB);
    expect(estimateTeamUploadBytes(25 * MiB)).toBeGreaterThan(25 * MiB);
  });

  it('建议规模按 80% 预警、超限后升级；同步硬上限优先级最高', () => {
    const zero = { items: 0, movements: 0, operations: 0 };
    expect(classifyDataScaleLevel(zero, 1 * MiB)).toBe('ok');

    expect(
      classifyDataScaleLevel(
        { items: Math.ceil(DATA_SCALE_RECOMMENDATIONS.items * 0.8), movements: 0, operations: 0 },
        1 * MiB
      )
    ).toBe('near');
    expect(
      classifyDataScaleLevel(
        { items: DATA_SCALE_RECOMMENDATIONS.items + 1, movements: 0, operations: 0 },
        1 * MiB
      )
    ).toBe('over');
    expect(
      classifyDataScaleLevel(
        { items: 0, movements: DATA_SCALE_RECOMMENDATIONS.movements + 1, operations: 0 },
        1 * MiB
      )
    ).toBe('over');
    expect(
      classifyDataScaleLevel(
        { items: 0, movements: 0, operations: DATA_SCALE_RECOMMENDATIONS.operations + 1 },
        1 * MiB
      )
    ).toBe('over');

    expect(classifyDataScaleLevel(zero, DATA_SCALE_RECOMMENDATIONS.uploadBytes)).toBe('near');
    expect(classifyDataScaleLevel(zero, DATA_SCALE_RECOMMENDATIONS.uploadBytes + 1)).toBe('over');
    expect(classifyDataScaleLevel(zero, Math.ceil(SYNC_JSON_BODY_LIMIT_BYTES * 0.8))).toBe('near-limit');
    expect(classifyDataScaleLevel(zero, SYNC_JSON_BODY_LIMIT_BYTES)).toBe('over-limit');
  });

  it('大字段的少数物料也会因快照体积触发容量预警', () => {
    const oversized = assessDataCapacity(
      input({
        items: [{ notes: 'x'.repeat(15 * MiB) }] as unknown as DataCapacityInput['items']
      })
    );
    expect(oversized.counts.items).toBe(1);
    expect(oversized.level).toBe('over-limit');
    expect(oversized.rawSnapshotBytes).toBeGreaterThan(15 * MiB);
  });
});
