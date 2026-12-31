/**
 * 控制字符检测与清理工具（C0 控制字符 0x00–0x1F，可选 DEL 0x7F）。
 *
 * 安全校验需要按字符码精确判断控制字符；集中在这里用循环实现，
 * 避免各模块散落含控制字符转义的正则字面量，也便于统一保留/替换策略。
 */

const C0_MAX = 0x1f;
const DEL = 0x7f;

export type ControlCharOptions = {
  /** 是否同时把 DEL（0x7F）视为控制字符。 */
  includeDel?: boolean;
};

export type ReplaceControlCharOptions = ControlCharOptions & {
  /** 保留不替换的控制字符集合，例如允许保留制表符与换行。 */
  preserve?: string;
};

function isControlCode(code: number, includeDel: boolean): boolean {
  return code <= C0_MAX || (includeDel && code === DEL);
}

export function hasControlChars(value: string, options: ControlCharOptions = {}): boolean {
  const includeDel = options.includeDel === true;
  for (let index = 0; index < value.length; index += 1) {
    if (isControlCode(value.charCodeAt(index), includeDel)) return true;
  }
  return false;
}

export function replaceControlChars(
  value: string,
  replacement: string,
  options: ReplaceControlCharOptions = {}
): string {
  const includeDel = options.includeDel === true;
  const preserve = new Set(options.preserve ?? '');
  let result = '';
  let lastCopied = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (!isControlCode(code, includeDel) || preserve.has(value[index])) continue;
    result += value.slice(lastCopied, index) + replacement;
    lastCopied = index + 1;
  }
  return lastCopied === 0 ? value : result + value.slice(lastCopied);
}

export function stripControlChars(value: string, options: ReplaceControlCharOptions = {}): string {
  return replaceControlChars(value, '', options);
}
