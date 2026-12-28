const PHYSICAL_LEN = 13;
const COUNTER_LEN = 6;

export type ParsedHlc = { physical: number; counter: number; deviceId: string };

/**
 * 混合逻辑时钟（HLC）：物理毫秒 + 逻辑计数 + 设备 ID。
 * 字典序即先后序；即使终端时钟有偏差，在观察到远端时间后也会单调递增。
 * 格式：`ppppppppppppp:cccccc:<deviceId>`（13 位十六进制毫秒 + 6 位十六进制计数）。
 */
export class HlcClock {
  private lastPhysical = 0;
  private counter = 0;
  readonly deviceId: string;

  constructor(deviceId: string, initial?: string | null) {
    this.deviceId = deviceId || 'device';
    if (initial) this.observe(initial);
  }

  observe(hlc: string | null | undefined): void {
    const parsed = parseHlc(hlc);
    if (!parsed) return;
    if (
      parsed.physical > this.lastPhysical ||
      (parsed.physical === this.lastPhysical && parsed.counter > this.counter)
    ) {
      this.lastPhysical = parsed.physical;
      this.counter = parsed.counter;
    }
  }

  tick(now: number = Date.now()): string {
    const physical = Math.max(0, Math.floor(now));
    if (physical > this.lastPhysical) {
      this.lastPhysical = physical;
      this.counter = 0;
    } else {
      this.counter += 1;
      if (this.counter > 0xffffff) {
        this.lastPhysical += 1;
        this.counter = 0;
      }
    }
    return formatHlc(this.lastPhysical, this.counter, this.deviceId);
  }

  current(): string {
    return formatHlc(this.lastPhysical, this.counter, this.deviceId);
  }
}

export function formatHlc(physical: number, counter: number, deviceId: string): string {
  return `${Math.max(0, Math.floor(physical)).toString(16).padStart(PHYSICAL_LEN, '0')}:${Math.max(0, counter).toString(16).padStart(COUNTER_LEN, '0')}:${deviceId}`;
}

export function parseHlc(hlc: string | null | undefined): ParsedHlc | null {
  if (!hlc) return null;
  const m = String(hlc).match(/^([0-9a-f]{13}):([0-9a-f]{6}):(.+)$/);
  if (!m) return null;
  const physical = parseInt(m[1], 16);
  const counter = parseInt(m[2], 16);
  if (!Number.isFinite(physical) || !Number.isFinite(counter)) return null;
  return { physical, counter, deviceId: m[3] };
}

/** 返回 >0 表示 a 比 b 新。 */
export function compareHlc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

/** 从一组 HLC 中取最大值（忽略非法值）。 */
export function maxHlc(values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const v of values) {
    if (!v || !parseHlc(v)) continue;
    if (!best || v > best) best = v;
  }
  return best;
}

/** 作为 LWW 的确定性 tie-break（使用 Web Crypto 随机 UUID 或传递的 deviceId）。 */
export function newDeviceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `dev-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}
