import type { AppSettings, Item, Movement } from '@/types';
import { cleanLine, cleanText } from '@/lib/normalize';
import { shortHash } from '@/lib/utils';
import { guessDeviceName, sanitizeSystemIdentityText } from '@/lib/system-identity';
import { stableStringify } from '@/lib/sync/merge';
import type { SystemIdentityInput } from './types';

/* 仓储各领域共享的规范化、标签与时间工具。 */

const META_KEYS = [
  'lcscCode', 'mpn', 'brand', 'pkg', 'category', 'description', 'params',
  'datasheetUrl', 'productUrl', 'imageUrl', 'iconMode', 'supplier', 'location', 'batch',
  'minStock', 'moq', 'notes'
] as const;

export function safeUrl(value: unknown): string {
  const s = cleanLine(value).replace(/^[<"']+|[>"']+$/g, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s.slice(0, 1000) : '';
}

export function safeNonNegInt(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(1_000_000_000, Math.round(n));
}

export function clampText(value: unknown, max: number, multiline = false): string {
  const s = multiline ? cleanText(value) : cleanLine(value);
  return s.length > max ? s.slice(0, max) : s;
}

export function cleanParams(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  let count = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = cleanLine(k).slice(0, 60);
    const val = cleanLine(v).slice(0, 240);
    if (key && val) out[key] = val;
    if (++count >= 60) break;
  }
  return out;
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}


export function deterministicReversalOperationId(originalId: string): string {
  return `undo-op-${shortHash(`undo-op|${originalId}`)}${shortHash(`undo-op-v2|${originalId}`)}`;
}

export function deterministicReversalMovementId(originalId: string, movementId: string): string {
  return `undo-mv-${shortHash(`undo-mv|${originalId}|${movementId}`)}${shortHash(`undo-mv-v2|${originalId}|${movementId}`)}`;
}

export function metadataEquals(a: Item, b: Item): boolean {
  for (const key of META_KEYS) {
    if (stableStringify(a[key]) !== stableStringify(b[key])) return false;
  }
  return true;
}

export function itemLabel(item: Pick<Item, 'mpn' | 'lcscCode'>): string {
  return `${item.mpn || item.lcscCode || '未命名物料'}${item.lcscCode ? ' · ' + item.lcscCode : ''}`;
}

export function itemMeta(item: Item): Movement['itemMeta'] {
  return { mpn: item.mpn, lcscCode: item.lcscCode, pkg: item.pkg, location: item.location, batch: item.batch };
}

export function parseIsoOrNow(createdAt?: string): { iso: string; ms: number } {
  if (createdAt) {
    const ms = new Date(createdAt).getTime();
    if (Number.isFinite(ms)) return { iso: new Date(ms).toISOString(), ms };
  }
  const ms = Date.now();
  return { iso: new Date(ms).toISOString(), ms };
}

export function defaultSettings(identity: SystemIdentityInput = {}): AppSettings {
  return {
    workspaceName: '我的元件库',
    actorName: sanitizeSystemIdentityText(identity.username, 30) || '我',
    deviceId:
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    deviceName: sanitizeSystemIdentityText(identity.deviceName, 40) || guessDeviceName(),
    defaultLocation: '默认库位',
    defaultSupplier: '立创商城',
    defaultMinStock: 10,
    onboardingDismissed: false
  };
}
