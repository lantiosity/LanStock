import type { ServerStorageConfig, SyncConfig, SyncData } from '@/types';

/**
 * 经验性容量边界（不是代码硬限制）：
 * - 当前版本每次仓储变更都会全量加载数据并重算应用签名，超过建议规模后交互与同步耗时会明显上升；
 * - 建议在达到上限前导出完整备份，并按《用户指南》的容量建议控制长期流水增长。
 */
export const DATA_SCALE_RECOMMENDATIONS = {
  items: 3_000,
  movements: 30_000,
  operations: 10_000,
  uploadBytes: 10 * 1024 * 1024
} as const;

/** 服务端 Git file/put 与团队存储 JSON 请求体上限（对应 server/app.ts 的 25mb）。 */
export const SYNC_JSON_BODY_LIMIT_BYTES = 25 * 1024 * 1024;

const COUNT_NEAR_RATIO = 0.8;
const HARD_LIMIT_NEAR_RATIO = 0.8;
const RECOMMENDED_UPLOAD_NEAR_RATIO = 0.8;
/** 同步数据对象中时间戳、别名与抑制 ID 等非主体字段的保守估算开销。 */
const DATA_METADATA_OVERHEAD_BYTES = 512;
/** 同步信封 format / version / kdf / cipher / deviceId 等字段的保守估算开销。 */
const ENVELOPE_OVERHEAD_BYTES = 512;
/** Git 代理请求 JSON 中仓库、路径、提交说明、身份等字段的保守估算开销。 */
const REQUEST_OVERHEAD_BYTES = 1024;
/** AES-GCM 认证标签长度（字节）。 */
const GCM_TAG_BYTES = 16;

export type DataCapacityTransport = 'local' | 'git-encrypted' | 'git-plain' | 'team';
export type DataScaleLevel = 'ok' | 'near' | 'over' | 'near-limit' | 'over-limit';
export type DataCapacityMetricKey = 'items' | 'movements' | 'operations' | 'upload';

export type DataCapacityMetric = {
  value: number;
  limit: number;
  ratio: number;
  exceeded: boolean;
};

export type DataCapacityReport = {
  counts: {
    items: number;
    movements: number;
    operations: number;
    devices: number;
  };
  /** 用于估算的未加密同步数据 JSON 字节数（不含主图缓存与本地令牌/口令）。 */
  rawSnapshotBytes: number;
  /** 当前（或最保守的）同步方式下，单次上传 JSON 请求体的估算字节数。 */
  uploadBytes: number;
  transport: DataCapacityTransport;
  /** 上传体积估算所采用的传输方式；未连接同步时按加密 Git 保守估算。 */
  estimateTransport: Exclude<DataCapacityTransport, 'local'>;
  uploadLimitBytes: number;
  uploadHardRatio: number;
  recommendations: typeof DATA_SCALE_RECOMMENDATIONS;
  metrics: Record<DataCapacityMetricKey, DataCapacityMetric>;
  level: DataScaleLevel;
};

export type DataCapacityInput = {
  items: SyncData['items'];
  movements: SyncData['movements'];
  operations: SyncData['operations'];
  devices: SyncData['devices'];
  itemAliases?: SyncData['itemAliases'];
  syncConfig?: Pick<SyncConfig, 'token' | 'repo' | 'encryption'> | null;
  serverStorage?: Pick<ServerStorageConfig, 'enabled'> | null;
};

function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * 估算 Git 模式下一次同步上传的 JSON 请求体大小。
 * - 加密模式：数据 JSON → AES-GCM 密文（+16 字节认证标签）→ Base64 写入信封 → 整份信封再 Base64 交给 Git 代理；
 * - 明文模式：数据 JSON 装入信封 → 信封 JSON 再 Base64 交给 Git 代理。
 * 这说明 25 MiB 的请求体上限对应的原始数据远小于 25 MiB，尤其是加密模式。
 */
export function estimateGitUploadBytes(rawSnapshotBytes: number, encrypted: boolean): number {
  const dataJsonBytes = Math.max(0, rawSnapshotBytes) + DATA_METADATA_OVERHEAD_BYTES;
  const fileBytes = encrypted
    ? base64Length(dataJsonBytes + GCM_TAG_BYTES) + ENVELOPE_OVERHEAD_BYTES
    : dataJsonBytes + ENVELOPE_OVERHEAD_BYTES;
  return base64Length(fileBytes) + REQUEST_OVERHEAD_BYTES;
}

/** 估算团队服务器 `PUT /api/storage/data` 的 JSON 请求体大小（不加密、不额外 Base64 包装）。 */
export function estimateTeamUploadBytes(rawSnapshotBytes: number): number {
  return Math.max(0, rawSnapshotBytes) + DATA_METADATA_OVERHEAD_BYTES + REQUEST_OVERHEAD_BYTES;
}

export function resolveSyncTransport(
  syncConfig: DataCapacityInput['syncConfig'],
  serverStorage: DataCapacityInput['serverStorage']
): DataCapacityTransport {
  if (serverStorage?.enabled) return 'team';
  if (syncConfig?.token && syncConfig.repo) return syncConfig.encryption ? 'git-encrypted' : 'git-plain';
  return 'local';
}

/**
 * 按经验建议规模与 25 MiB 请求体硬上限判定容量等级。
 * 判定优先级：超过硬上限 → 接近硬上限（80%）→ 超出建议规模 → 接近建议规模（80%）→ 正常。
 */
export function classifyDataScaleLevel(
  counts: Pick<DataCapacityReport['counts'], 'items' | 'movements' | 'operations'>,
  uploadBytes: number
): DataScaleLevel {
  const countRatios = [
    counts.items / DATA_SCALE_RECOMMENDATIONS.items,
    counts.movements / DATA_SCALE_RECOMMENDATIONS.movements,
    counts.operations / DATA_SCALE_RECOMMENDATIONS.operations
  ];
  const uploadHardRatio = uploadBytes / SYNC_JSON_BODY_LIMIT_BYTES;
  const uploadRatio = uploadBytes / DATA_SCALE_RECOMMENDATIONS.uploadBytes;
  if (uploadBytes >= SYNC_JSON_BODY_LIMIT_BYTES) return 'over-limit';
  if (uploadHardRatio >= HARD_LIMIT_NEAR_RATIO) return 'near-limit';
  if (countRatios.some((ratio) => ratio > 1) || uploadRatio > 1) return 'over';
  if (
    countRatios.some((ratio) => ratio >= COUNT_NEAR_RATIO) ||
    uploadRatio >= RECOMMENDED_UPLOAD_NEAR_RATIO
  ) {
    return 'near';
  }
  return 'ok';
}

/**
 * 评估当前工作区的数据规模与同步上传余量。
 * 原始大小为实际序列化测量；上传请求大小为按当前传输方式计算的保守估算。
 */
export function assessDataCapacity(input: DataCapacityInput): DataCapacityReport {
  const counts = {
    items: input.items.length,
    movements: input.movements.length,
    operations: input.operations.length,
    devices: input.devices.length
  };
  const measured = {
    schemaVersion: 1,
    items: input.items,
    movements: input.movements,
    operations: input.operations,
    devices: input.devices,
    ...(input.itemAliases && Object.keys(input.itemAliases).length > 0 ? { itemAliases: input.itemAliases } : {})
  };
  const rawSnapshotBytes = utf8ByteLength(JSON.stringify(measured));
  const transport = resolveSyncTransport(input.syncConfig, input.serverStorage);
  const estimateTransport: DataCapacityReport['estimateTransport'] =
    transport === 'local' ? 'git-encrypted' : transport;
  const uploadBytes =
    estimateTransport === 'team'
      ? estimateTeamUploadBytes(rawSnapshotBytes)
      : estimateGitUploadBytes(rawSnapshotBytes, estimateTransport === 'git-encrypted');

  const metric = (value: number, limit: number): DataCapacityMetric => ({
    value,
    limit,
    ratio: limit > 0 ? value / limit : 0,
    exceeded: value > limit
  });
  const metrics: DataCapacityReport['metrics'] = {
    items: metric(counts.items, DATA_SCALE_RECOMMENDATIONS.items),
    movements: metric(counts.movements, DATA_SCALE_RECOMMENDATIONS.movements),
    operations: metric(counts.operations, DATA_SCALE_RECOMMENDATIONS.operations),
    upload: metric(uploadBytes, DATA_SCALE_RECOMMENDATIONS.uploadBytes)
  };
  const uploadHardRatio = uploadBytes / SYNC_JSON_BODY_LIMIT_BYTES;
  const level = classifyDataScaleLevel(counts, uploadBytes);

  return {
    counts,
    rawSnapshotBytes,
    uploadBytes,
    transport,
    estimateTransport,
    uploadLimitBytes: SYNC_JSON_BODY_LIMIT_BYTES,
    uploadHardRatio,
    recommendations: DATA_SCALE_RECOMMENDATIONS,
    metrics,
    level
  };
}
