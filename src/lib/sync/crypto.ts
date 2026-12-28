import type { SyncData, SyncEnvelope } from '@/types';

export const PBKDF2_ITERATIONS = 310_000;
const SYNC_FORMAT = 'lanstock-sync';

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
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  try {
    const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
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
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: bytesToBase64(salt) },
      cipher: { name: 'AES-GCM', iv: bytesToBase64(iv), tagLength: 128 },
      payload: bytesToBase64(ciphertext)
    };
  } catch (err) {
    if (err instanceof SyncCryptoError) throw err;
    throw new SyncCryptoError('ENCRYPTION_FAILED', '同步数据加密失败，请重试');
  }
}

export async function decodeSyncEnvelope(envelope: SyncEnvelope, passphrase?: string): Promise<SyncData> {
  if (!envelope.encrypted) {
    validateSyncData(envelope.data);
    return envelope.data;
  }
  if (!passphrase) {
    throw new SyncCryptoError('PASSPHRASE_REQUIRED', '远端同步数据已加密，请输入同步口令');
  }
  try {
    const salt = base64ToBytes(envelope.kdf.salt);
    const iv = base64ToBytes(envelope.cipher.iv);
    const payload = base64ToBytes(envelope.payload);
    const key = await deriveAesKey(passphrase, salt, envelope.kdf.iterations || PBKDF2_ITERATIONS);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, tagLength: envelope.cipher.tagLength || 128 },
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
    if (!parsed.kdf?.salt || !parsed.cipher?.iv) {
      throw new SyncCryptoError('INVALID_ENVELOPE', '远端加密同步数据缺少必要参数');
    }
  } else {
    validateSyncData(parsed.data);
  }
  return parsed;
}

export function validateSyncData(value: unknown): asserts value is SyncData {
  if (!value || typeof value !== 'object') {
    throw new SyncCryptoError('INVALID_DATA', '同步数据结构无效');
  }
  const d = value as Record<string, unknown>;
  if (d.schemaVersion !== 1) {
    throw new SyncCryptoError('INVALID_DATA', '同步数据版本不兼容，请升级 LanStock 后再同步');
  }
  if (!Array.isArray(d.items) || !Array.isArray(d.movements) || !Array.isArray(d.operations) || !Array.isArray(d.devices)) {
    throw new SyncCryptoError('INVALID_DATA', '同步数据缺少必要的库存、流水或单据列表');
  }
}
