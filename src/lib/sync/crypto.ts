import type { SyncData, SyncEnvelope } from '@/types';
import { hasControlChars } from '@shared/control-chars';

export const PBKDF2_ITERATIONS = 310_000;
export const SYNC_KDF_MIN_ITERATIONS = 100_000;
export const SYNC_KDF_MAX_ITERATIONS = 1_000_000;
export const SYNC_SALT_MIN_BYTES = 16;
export const SYNC_IV_BYTES = 12;
const SYNC_FORMAT = 'lanstock-sync';
const SYNC_GCM_TAG_LENGTH = 128;
const MAX_TIME_LENGTH = 64;
const MAX_ID_LENGTH = 256;
const MAX_LWW_LENGTH = 300;
const MAX_URL_LENGTH = 1000;
const MAX_FINITE_AMOUNT = 1_000_000_000_000;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const MOVEMENT_TYPES = new Set(['in', 'out', 'adjust']);
const MOVEMENT_SOURCES = new Set(['order', 'scan', 'lcsc', 'manual', 'import', 'quick', 'bom', 'bulk', 'count', 'system']);
const OPERATION_KINDS = new Set(['inbound', 'outbound', 'adjust', 'reversal']);
const OPERATION_METHODS = new Set(['order', 'scan', 'lcsc', 'manual', 'import', 'quick', 'bom', 'bulk', 'count', 'undo', 'system']);

type EncryptedSyncEnvelope = Extract<SyncEnvelope, { encrypted: true }>;

export class SyncCryptoError extends Error {
  code: 'WRONG_PASSPHRASE' | 'INVALID_ENVELOPE' | 'INVALID_DATA' | 'ENCRYPTION_FAILED' | 'PASSPHRASE_REQUIRED';
  constructor(code: SyncCryptoError['code'], message: string) {
    super(message);
    this.name = 'SyncCryptoError';
    this.code = code;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const clean = String(base64 ?? '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array();
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据编码损坏（Base64 无效）');
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function textToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function base64ToText(base64: string): string {
  return new TextDecoder().decode(base64ToBytes(base64));
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验 PBKDF2 / AES-GCM 参数边界，返回解码后的盐值、IV 与迭代次数。 */
function decodeSyncCryptoParams(
  kdfValue: unknown,
  cipherValue: unknown
): { iterations: number; salt: Uint8Array; iv: Uint8Array } {
  if (!isRecord(kdfValue)) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据缺少有效的密钥派生参数');
  }
  if (kdfValue.name !== 'PBKDF2') {
    throw new SyncCryptoError('INVALID_ENVELOPE', '不支持的密钥派生算法');
  }
  if (kdfValue.hash !== 'SHA-256') {
    throw new SyncCryptoError('INVALID_ENVELOPE', '不支持的密钥派生哈希算法');
  }
  const iterations = kdfValue.iterations;
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < SYNC_KDF_MIN_ITERATIONS ||
    iterations > SYNC_KDF_MAX_ITERATIONS
  ) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '密钥派生迭代次数超出安全范围');
  }
  if (typeof kdfValue.salt !== 'string' || kdfValue.salt.length === 0) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据缺少盐值');
  }
  if (!isRecord(cipherValue)) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据缺少有效的加密参数');
  }
  if (cipherValue.name !== 'AES-GCM') {
    throw new SyncCryptoError('INVALID_ENVELOPE', '不支持的同步加密算法');
  }
  if (cipherValue.tagLength !== SYNC_GCM_TAG_LENGTH) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '不支持的同步认证标签长度');
  }
  if (typeof cipherValue.iv !== 'string' || cipherValue.iv.length === 0) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据缺少初始向量');
  }
  const salt = base64ToBytes(kdfValue.salt);
  if (salt.length < SYNC_SALT_MIN_BYTES) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据盐值长度不足');
  }
  const iv = base64ToBytes(cipherValue.iv);
  if (iv.length !== SYNC_IV_BYTES) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据初始向量长度不正确');
  }
  return { iterations, salt, iv };
}

/** 校验加密参数（加密与解密共用），确保非法迭代次数/算法/盐值/IV 不会进入 WebCrypto。 */
export function validateSyncCryptoParams(kdf: unknown, cipher: unknown): void {
  decodeSyncCryptoParams(kdf, cipher);
}

/** 在派生密钥与解密之前校验整个加密信封；非法信封统一抛 INVALID_ENVELOPE。 */
export function validateEncryptedEnvelope(envelope: unknown): asserts envelope is EncryptedSyncEnvelope {
  if (!isRecord(envelope)) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据信封格式无效');
  }
  if (envelope.encrypted !== true) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据未加密');
  }
  decodeSyncCryptoParams(envelope.kdf, envelope.cipher);
  if (typeof envelope.payload !== 'string' || envelope.payload.length === 0) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '远端加密同步数据缺少密文');
  }
}

async function deriveAesKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** 生成同步信封。encrypted=true 时必须提供同步口令（至少 8 位）。 */
export async function encodeSyncData(
  data: SyncData,
  opts: { encrypted: boolean; passphrase?: string; deviceId: string; updatedAt?: string }
): Promise<SyncEnvelope> {
  const updatedAt = opts.updatedAt ?? new Date().toISOString();
  if (!opts.encrypted) {
    return {
      format: SYNC_FORMAT,
      version: 1,
      encrypted: false,
      updatedAt,
      deviceId: opts.deviceId,
      data
    };
  }
  const passphrase = opts.passphrase ?? '';
  if (!passphrase) throw new SyncCryptoError('PASSPHRASE_REQUIRED', '请先设置同步口令以启用端到端加密');
  const salt = crypto.getRandomValues(new Uint8Array(SYNC_SALT_MIN_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(SYNC_IV_BYTES));
  const kdf: EncryptedSyncEnvelope['kdf'] = {
    name: 'PBKDF2',
    hash: 'SHA-256',
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt)
  };
  const cipher: EncryptedSyncEnvelope['cipher'] = {
    name: 'AES-GCM',
    iv: bytesToBase64(iv),
    tagLength: 128
  };
  try {
    // 加密前也校验自身参数，避免生成客户端自己都无法接受的非法信封。
    validateSyncCryptoParams(kdf, cipher);
    const key = await deriveAesKey(passphrase, salt, kdf.iterations);
    const plaintext = new TextEncoder().encode(JSON.stringify(data));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, tagLength: 128 }, key, plaintext as BufferSource)
    );
    return {
      format: SYNC_FORMAT,
      version: 1,
      encrypted: true,
      updatedAt,
      deviceId: opts.deviceId,
      kdf,
      cipher,
      payload: bytesToBase64(ciphertext)
    };
  } catch (err) {
    if (err instanceof SyncCryptoError) throw err;
    throw new SyncCryptoError('ENCRYPTION_FAILED', '同步数据加密失败，请重试');
  }
}

export async function decodeSyncEnvelope(envelope: SyncEnvelope, passphrase?: string): Promise<SyncData> {
  if (!isRecord(envelope)) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '同步数据信封格式无效');
  }
  if (!envelope.encrypted) {
    validateSyncData(envelope.data);
    return envelope.data;
  }
  // H-4：解密前先校验算法与参数边界，不把非法迭代次数/标签长度交给 WebCrypto。
  validateEncryptedEnvelope(envelope);
  if (!passphrase) {
    throw new SyncCryptoError('PASSPHRASE_REQUIRED', '远端同步数据已加密，请输入同步口令');
  }
  try {
    const { iterations, salt, iv } = decodeSyncCryptoParams(envelope.kdf, envelope.cipher);
    const payload = base64ToBytes(envelope.payload);
    const key = await deriveAesKey(passphrase, salt, iterations);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, tagLength: SYNC_GCM_TAG_LENGTH },
        key,
        payload as BufferSource
      )
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(plaintext));
    } catch {
      throw new SyncCryptoError('INVALID_DATA', '同步数据解密后无法解析');
    }
    validateSyncData(parsed);
    return parsed as SyncData;
  } catch (err) {
    if (err instanceof SyncCryptoError) throw err;
    throw new SyncCryptoError('WRONG_PASSPHRASE', '同步口令错误，或远端同步数据已损坏');
  }
}

export function isSyncEnvelope(value: unknown): value is SyncEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.format !== SYNC_FORMAT || v.version !== 1 || typeof v.encrypted !== 'boolean') return false;
  if (v.encrypted) {
    return (
      typeof v.payload === 'string' &&
      !!v.kdf && typeof v.kdf === 'object' &&
      !!v.cipher && typeof v.cipher === 'object'
    );
  }
  return !!v.data && typeof v.data === 'object';
}

export function parseSyncEnvelope(raw: string): SyncEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SyncCryptoError('INVALID_ENVELOPE', '远端同步文件不是有效的 JSON，已停止同步以保护数据');
  }
  if (!isSyncEnvelope(parsed)) {
    throw new SyncCryptoError('INVALID_ENVELOPE', '远端文件不是 LanStock 同步数据（或版本不受支持）');
  }
  if (parsed.encrypted) {
    validateEncryptedEnvelope(parsed);
  } else {
    validateSyncData(parsed.data);
  }
  return parsed;
}

function invalidSyncData(path: string, message: string): never {
  throw new SyncCryptoError('INVALID_DATA', `同步数据无效（${path}）：${message}`);
}

function isSafeTimeString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TIME_LENGTH &&
    ISO_TIME_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isSafeLww(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LWW_LENGTH &&
    !hasControlChars(value, { includeDel: true })
  );
}

/** 与仓储 safeUrl 相同的清洗口径：空白/引号包裹的 http(s) 链接视为安全，其余非空值一律拒绝。 */
function cleanLineText(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/\s+/g, ' ');
}

function assertStringField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  opts: { allowEmpty?: boolean; maxLength?: number } = {}
): string {
  const value = record[key];
  if (typeof value !== 'string') invalidSyncData(`${path}.${key}`, '必须为字符串');
  if (!opts.allowEmpty && value.trim().length === 0) invalidSyncData(`${path}.${key}`, '不能为空');
  if (opts.maxLength !== undefined && value.length > opts.maxLength) invalidSyncData(`${path}.${key}`, '长度超出限制');
  return value;
}

function assertOptionalStringField(record: Record<string, unknown>, key: string, path: string): void {
  const value = record[key];
  if (value !== undefined && typeof value !== 'string') invalidSyncData(`${path}.${key}`, '必须为字符串');
}

function assertOptionalBooleanField(record: Record<string, unknown>, key: string, path: string): void {
  const value = record[key];
  if (value !== undefined && typeof value !== 'boolean') invalidSyncData(`${path}.${key}`, '必须为布尔值');
}

function assertTimeField(record: Record<string, unknown>, key: string, path: string): void {
  if (!isSafeTimeString(record[key])) invalidSyncData(`${path}.${key}`, '必须为合法的时间字符串');
}

function assertFiniteAmount(value: unknown, path: string, opts: { min?: number } = {}): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalidSyncData(path, '必须为有限数字');
  if (opts.min !== undefined && value < opts.min) invalidSyncData(path, `不能小于 ${opts.min}`);
  if (Math.abs(value) > MAX_FINITE_AMOUNT) invalidSyncData(path, '数值超出合理范围');
  return value;
}

function assertUrlField(record: Record<string, unknown>, key: string, path: string): void {
  const raw = record[key];
  if (typeof raw !== 'string') invalidSyncData(`${path}.${key}`, '必须为字符串链接');
  const cleaned = cleanLineText(raw).replace(/^[<"']+|[>"']+$/g, '');
  if (!cleaned) return; // 空链接合法
  if (!/^https?:\/\//i.test(cleaned)) {
    invalidSyncData(`${path}.${key}`, '只允许 http:// 或 https:// 链接');
  }
  if (cleaned.length > MAX_URL_LENGTH) invalidSyncData(`${path}.${key}`, '链接过长');
}

function validateItem(value: unknown, index: number): void {
  const path = `items[${index}]`;
  if (!isRecord(value)) invalidSyncData(path, '必须为对象');
  const item = value;
  assertStringField(item, 'id', path, { maxLength: MAX_ID_LENGTH });
  const lcscCode = assertStringField(item, 'lcscCode', path, { allowEmpty: true });
  const mpn = assertStringField(item, 'mpn', path, { allowEmpty: true });
  if (!mpn.trim() && !lcscCode.trim()) invalidSyncData(path, '缺少型号或立创编号');
  for (const key of ['brand', 'pkg', 'category', 'description', 'supplier', 'location', 'batch', 'notes']) {
    assertStringField(item, key, path, { allowEmpty: true });
  }
  if (!isRecord(item.params)) invalidSyncData(`${path}.params`, '必须为对象');
  for (const [key, param] of Object.entries(item.params)) {
    if (typeof param !== 'string') invalidSyncData(`${path}.params.${key}`, '参数值必须为字符串');
  }
  for (const key of ['datasheetUrl', 'productUrl', 'imageUrl']) assertUrlField(item, key, path);
  if (item.iconMode !== undefined && item.iconMode !== 'auto' && item.iconMode !== 'builtin') {
    invalidSyncData(`${path}.iconMode`, '只能为 auto 或 builtin');
  }
  assertFiniteAmount(item.stock, `${path}.stock`, { min: 0 });
  if (!Number.isInteger(item.stock)) invalidSyncData(`${path}.stock`, '必须为非负整数');
  assertFiniteAmount(item.minStock, `${path}.minStock`, { min: 0 });
  assertFiniteAmount(item.unitCost, `${path}.unitCost`, { min: 0 });
  assertFiniteAmount(item.moq, `${path}.moq`, { min: 0 });
  assertTimeField(item, 'createdAt', path);
  assertTimeField(item, 'updatedAt', path);
  if (item.deletedAt !== null && item.deletedAt !== undefined && !isSafeTimeString(item.deletedAt)) {
    invalidSyncData(`${path}.deletedAt`, '必须为 null 或合法的时间字符串');
  }
  if (!isSafeLww(item.lww)) invalidSyncData(`${path}.lww`, '必须为合法的字符串');
  assertOptionalBooleanField(item, 'isDemo', path);
  if (item.naturalKeyHistory !== undefined) {
    if (!Array.isArray(item.naturalKeyHistory) || item.naturalKeyHistory.length > 256) {
      invalidSyncData(`${path}.naturalKeyHistory`, '必须为不超过 256 项的数组');
    }
    item.naturalKeyHistory.forEach((entry, spanIndex) => {
      const spanPath = `${path}.naturalKeyHistory[${spanIndex}]`;
      if (!isRecord(entry)) invalidSyncData(spanPath, '必须为对象');
      assertStringField(entry, 'id', spanPath, { maxLength: MAX_ID_LENGTH });
      if (!isSafeTimeString(entry.createdAt)) invalidSyncData(`${spanPath}.createdAt`, '必须为合法时间');
      if (entry.deletedAt !== null && entry.deletedAt !== undefined && !isSafeTimeString(entry.deletedAt)) {
        invalidSyncData(`${spanPath}.deletedAt`, '必须为 null 或合法的时间字符串');
      }
    });
  }
}

function validateMovement(value: unknown, index: number): void {
  const path = `movements[${index}]`;
  if (!isRecord(value)) invalidSyncData(path, '必须为对象');
  const movement = value;
  assertStringField(movement, 'id', path, { maxLength: MAX_ID_LENGTH });
  assertStringField(movement, 'operationId', path, { maxLength: MAX_ID_LENGTH });
  assertStringField(movement, 'itemId', path, { maxLength: MAX_ID_LENGTH });
  assertStringField(movement, 'itemLabel', path, { allowEmpty: true });
  if (!isRecord(movement.itemMeta)) invalidSyncData(`${path}.itemMeta`, '必须为对象');
  for (const key of ['mpn', 'lcscCode', 'pkg', 'location', 'batch']) {
    if (typeof movement.itemMeta[key] !== 'string') invalidSyncData(`${path}.itemMeta.${key}`, '必须为字符串');
  }
  if (typeof movement.type !== 'string' || !MOVEMENT_TYPES.has(movement.type)) {
    invalidSyncData(`${path}.type`, '只能为 in、out 或 adjust');
  }
  assertFiniteAmount(movement.delta, `${path}.delta`);
  if (!Number.isInteger(movement.delta)) invalidSyncData(`${path}.delta`, '必须为整数');
  assertFiniteAmount(movement.unitCost, `${path}.unitCost`, { min: 0 });
  if (movement.costBefore !== undefined) {
    assertFiniteAmount(movement.costBefore, `${path}.costBefore`, { min: 0 });
  }
  if (movement.stockTarget !== undefined) {
    const target = assertFiniteAmount(movement.stockTarget, `${path}.stockTarget`, { min: 0 });
    if (!Number.isInteger(target)) invalidSyncData(`${path}.stockTarget`, '必须为非负整数');
  }
  assertStringField(movement, 'project', path, { allowEmpty: true });
  assertTimeField(movement, 'createdAt', path);
  assertStringField(movement, 'actor', path, { allowEmpty: true });
  assertStringField(movement, 'note', path, { allowEmpty: true });
  if (typeof movement.source !== 'string' || !MOVEMENT_SOURCES.has(movement.source)) {
    invalidSyncData(`${path}.source`, '来源无效');
  }
  assertOptionalStringField(movement, 'sourceKey', path);
  assertOptionalBooleanField(movement, 'isReversal', path);
  assertOptionalStringField(movement, 'reversesOperationId', path);
  assertOptionalBooleanField(movement, 'isOpening', path);
  assertOptionalBooleanField(movement, 'isDemo', path);
}

function validateOperation(value: unknown, index: number): void {
  const path = `operations[${index}]`;
  if (!isRecord(value)) invalidSyncData(path, '必须为对象');
  const operation = value;
  assertStringField(operation, 'id', path, { maxLength: MAX_ID_LENGTH });
  if (typeof operation.kind !== 'string' || !OPERATION_KINDS.has(operation.kind)) {
    invalidSyncData(`${path}.kind`, '单据类型无效');
  }
  if (typeof operation.method !== 'string' || !OPERATION_METHODS.has(operation.method)) {
    invalidSyncData(`${path}.method`, '单据方式无效');
  }
  assertStringField(operation, 'title', path, { allowEmpty: true });
  assertStringField(operation, 'ref', path, { allowEmpty: true });
  assertStringField(operation, 'project', path, { allowEmpty: true });
  assertStringField(operation, 'actor', path, { allowEmpty: true });
  assertStringField(operation, 'note', path, { allowEmpty: true });
  assertOptionalStringField(operation, 'sourceFile', path);
  assertTimeField(operation, 'createdAt', path);
  if (
    operation.reversesOperationId !== undefined &&
    operation.reversesOperationId !== null &&
    typeof operation.reversesOperationId !== 'string'
  ) {
    invalidSyncData(`${path}.reversesOperationId`, '必须为字符串或 null');
  }
  assertOptionalBooleanField(operation, 'isDemo', path);
}

function validateDevice(value: unknown, index: number): void {
  const path = `devices[${index}]`;
  if (!isRecord(value)) invalidSyncData(path, '必须为对象');
  const device = value;
  assertStringField(device, 'id', path, { maxLength: MAX_ID_LENGTH });
  assertStringField(device, 'name', path, { allowEmpty: true });
  assertTimeField(device, 'createdAt', path);
  assertTimeField(device, 'lastSeenAt', path);
}

export function validateSyncData(value: unknown): asserts value is SyncData {
  if (!isRecord(value)) {
    throw new SyncCryptoError('INVALID_DATA', '同步数据结构无效');
  }
  const d = value;
  if (d.schemaVersion !== 1) {
    throw new SyncCryptoError('INVALID_DATA', '同步数据版本不兼容，请升级 LanStock 后再同步');
  }
  if (!Array.isArray(d.items) || !Array.isArray(d.movements) || !Array.isArray(d.operations) || !Array.isArray(d.devices)) {
    throw new SyncCryptoError('INVALID_DATA', '同步数据缺少必要的库存、流水或单据列表');
  }
  if (!isSafeTimeString(d.generatedAt)) invalidSyncData('generatedAt', '必须为合法的时间字符串');
  d.items.forEach((item, index) => validateItem(item, index));
  d.movements.forEach((movement, index) => validateMovement(movement, index));
  d.operations.forEach((operation, index) => validateOperation(operation, index));
  d.devices.forEach((device, index) => validateDevice(device, index));
  if (d.itemAliases !== undefined) {
    if (!isRecord(d.itemAliases) || Array.isArray(d.itemAliases)) {
      invalidSyncData('itemAliases', '必须为历史 ID 到当前 ID 的对象映射');
    }
    for (const [from, to] of Object.entries(d.itemAliases)) {
      if (!from || from.length > MAX_ID_LENGTH) invalidSyncData('itemAliases', '历史 ID 无效');
      if (typeof to !== 'string' || !to || to.length > MAX_ID_LENGTH) {
        invalidSyncData(`itemAliases.${from}`, '当前 ID 必须为非空字符串');
      }
    }
  }
  if (d.suppressedMovementIds !== undefined) {
    if (!Array.isArray(d.suppressedMovementIds)) {
      invalidSyncData('suppressedMovementIds', '必须为流水 ID 数组');
    }
    for (const id of d.suppressedMovementIds) {
      if (typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH) {
        invalidSyncData('suppressedMovementIds', '包含无效的流水 ID');
      }
    }
  }
  for (const [field, label] of [
    ['suppressedItemIds', '物料'],
    ['suppressedOperationIds', '单据'],
    ['sourceKeySuppressedMovementIds', '源包装去重流水']
  ] as const) {
    const ids = d[field];
    if (ids === undefined) continue;
    if (!Array.isArray(ids)) invalidSyncData(field, `必须为${label} ID 数组`);
    for (const id of ids) {
      if (typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH) {
        invalidSyncData(field, `包含无效的${label} ID`);
      }
    }
  }
  if (d.historyCompaction !== undefined) {
    const compaction = d.historyCompaction;
    if (!isRecord(compaction)) invalidSyncData('historyCompaction', '必须为对象');
    assertStringField(compaction, 'id', 'historyCompaction', { maxLength: MAX_ID_LENGTH });
    assertTimeField(compaction, 'cutoffAt', 'historyCompaction');
    assertTimeField(compaction, 'compactedAt', 'historyCompaction');
    assertStringField(compaction, 'openingOperationId', 'historyCompaction', { maxLength: MAX_ID_LENGTH });
    for (const key of ['compactedMovementCount', 'openingMovementCount'] as const) {
      const count = compaction[key];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        invalidSyncData(`historyCompaction.${key}`, '必须为非负整数');
      }
    }
    if (!Array.isArray(compaction.lineage) || compaction.lineage.length === 0 || compaction.lineage.length > 100) {
      invalidSyncData('historyCompaction.lineage', '必须为非空的压缩链路数组');
    }
    const seenLineage = new Set<string>();
    for (const id of compaction.lineage as unknown[]) {
      if (typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH || seenLineage.has(id)) {
        invalidSyncData('historyCompaction.lineage', '包含无效或重复的压缩标识');
      }
      seenLineage.add(id as string);
    }
    if (compaction.lineage[compaction.lineage.length - 1] !== compaction.id) {
      invalidSyncData('historyCompaction.lineage', '最后一个标识必须等于当前压缩 id');
    }
    if (!d.operations.some((operation) => isRecord(operation) && operation.id === compaction.openingOperationId)) {
      invalidSyncData('historyCompaction.openingOperationId', '引用的期初结转单据不存在');
    }
  }
}
