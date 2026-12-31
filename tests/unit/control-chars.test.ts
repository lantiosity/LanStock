import { describe, expect, it } from 'vitest';
import { hasControlChars, replaceControlChars, stripControlChars } from '@shared/control-chars';

describe('控制字符检测与清理', () => {
  it('识别 C0 控制字符，并按需把 DEL 纳入范围', () => {
    const del = String.fromCharCode(0x7f);
    expect(hasControlChars('abc')).toBe(false);
    expect(hasControlChars(`a${String.fromCharCode(0)}b`)).toBe(true);
    expect(hasControlChars(`a${del}b`)).toBe(false);
    expect(hasControlChars(`a${del}b`, { includeDel: true })).toBe(true);
  });

  it('替换控制字符时可保留换行、制表等白名单字符', () => {
    const value = `a${String.fromCharCode(1)}\t\n${String.fromCharCode(0x7f)}b`;
    expect(replaceControlChars(value, ' ', { includeDel: true, preserve: '\t\n\r' })).toBe('a \t\n b');
  });

  it('移除控制字符时保留普通文本与非控制 Unicode 字符', () => {
    const value = `前${String.fromCharCode(8)}中${String.fromCharCode(0x1f)}后`;
    expect(stripControlChars(value)).toBe('前中后');
    expect(stripControlChars('电阻 10kΩ')).toBe('电阻 10kΩ');
  });
});
