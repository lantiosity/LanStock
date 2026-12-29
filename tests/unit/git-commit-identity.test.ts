import { describe, expect, it } from 'vitest';
import { gitCommitIdentityForDevice } from '@/lib/git-commit-identity';

describe('同步仓库设备提交身份', () => {
  it('以设备名作为作者名称，邮箱由设备 ID 稳定派生', () => {
    expect(gitCommitIdentityForDevice({ id: '3f1a2b4c-5d6e', name: '研发笔记本 · 上海' })).toEqual({
      name: '研发笔记本 · 上海',
      email: 'lanstock+3f1a2b4c-5d6e@lanstock.local'
    });
    // 空白归一化、去除控制字符
    expect(gitCommitIdentityForDevice({ id: 'abc_123', name: '  Work \n  Station\t02  ' })).toEqual({
      name: 'Work Station 02',
      email: 'lanstock+abc_123@lanstock.local'
    });
  });

  it('空设备名回退默认名称，设备 ID 过滤为安全字符并限制长度', () => {
    const empty = gitCommitIdentityForDevice({ id: '', name: '   ' });
    expect(empty).toEqual({ name: 'LanStock 设备', email: 'lanstock+device@lanstock.local' });
    const long = gitCommitIdentityForDevice({ id: `id with spaces!${'x'.repeat(100)}`, name: '名'.repeat(120) });
    expect(long.name.length).toBe(80);
    expect(long.email).toMatch(/^lanstock\+idwithspacesx{52}@lanstock\.local$/);
  });
});
