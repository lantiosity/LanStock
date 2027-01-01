import { describe, expect, it, vi } from 'vitest';
import type { ServerStorageConfig, SyncConfig } from '@/types';
import { withSyncTargetBindingLock } from '@/lib/sync/engine';
import { isSameSyncBinding, persistAutoSyncToggle, type AutoSyncConfigTarget } from '@/lib/sync/auto-sync';

function makeConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    provider: 'github',
    token: 'ghu-token-1',
    refreshToken: 'ghr-refresh-1',
    tokenExpiresAt: 1_800_000_000_000,
    refreshTokenExpiresAt: 1_810_000_000_000,
    accountLogin: 'lan-dev',
    accountName: 'Lan Dev',
    accountAvatarUrl: '',
    accountHtmlUrl: '',
    owner: 'lan-dev',
    repo: 'lanstock-sync',
    repoId: '1',
    branch: 'main',
    repoUrl: 'https://github.com/lan-dev/lanstock-sync',
    encryption: true,
    passphrase: 'pass-1',
    autoSync: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastSyncAt: null,
    lastStatus: 'idle',
    lastMessage: '',
    lastError: '',
    lastRemoteVersion: null,
    lastRemoteRevision: null,
    lastSummary: '',
    ...overrides
  };
}

function teamConfig(overrides: Partial<ServerStorageConfig> = {}): ServerStorageConfig {
  return {
    enabled: true,
    serverUrl: 'https://inventory.example.com',
    token: 'team-token',
    serverName: '团队库存',
    lastSyncAt: null,
    lastStatus: 'idle',
    lastError: '',
    lastRevision: null,
    ...overrides
  };
}

function makeTarget(initial: { config: SyncConfig | null; team?: ServerStorageConfig | null }) {
  let config = initial.config;
  const team = initial.team ?? null;
  const saveSyncConfig = vi.fn(async (next: SyncConfig | null) => {
    config = next;
  });
  const target: AutoSyncConfigTarget = {
    getServerStorageConfig: vi.fn(async () => team),
    getSyncConfig: vi.fn(async () => config),
    saveSyncConfig
  };
  return {
    target,
    saveSyncConfig,
    getConfig: () => config,
    setConfig: (next: SyncConfig) => {
      config = next;
    }
  };
}

describe('自动同步开关并发写回保护', () => {
  it('等待绑定锁后读取最新配置，只改 autoSync 并保留后台续期写入的新令牌', async () => {
    const initial = makeConfig();
    const state = makeTarget({ config: initial });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const locked = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withSyncTargetBindingLock(async () => {
      entered();
      await gate;
      state.setConfig({
        ...initial,
        token: 'ghu-token-rotated',
        refreshToken: 'ghr-refresh-rotated',
        tokenExpiresAt: 1_900_000_000_000,
        autoSync: false
      });
    });
    await locked;
    const toggle = persistAutoSyncToggle(state.target, initial, true);
    release();
    await holder;
    await toggle;

    const saved = state.getConfig();
    expect(saved).toMatchObject({
      autoSync: true,
      token: 'ghu-token-rotated',
      refreshToken: 'ghr-refresh-rotated',
      tokenExpiresAt: 1_900_000_000_000,
      passphrase: 'pass-1',
      repo: 'lanstock-sync'
    });
    expect(state.saveSyncConfig).toHaveBeenCalledTimes(1);
    expect(state.saveSyncConfig).toHaveBeenCalledWith(saved);
    expect(isSameSyncBinding(saved!, initial)).toBe(true);
  });

  it('团队存储已启用时不写回旧 Git 配置', async () => {
    const initial = makeConfig();
    const state = makeTarget({ config: initial, team: teamConfig() });
    await expect(persistAutoSyncToggle(state.target, initial, true)).rejects.toThrow(/团队服务器存储/);
    expect(state.saveSyncConfig).not.toHaveBeenCalled();
    expect(state.getConfig()).toEqual(initial);
  });

  it('锁内发现连接已断开或绑定身份变更时拒绝写入', async () => {
    const initial = makeConfig();
    const disconnected = makeTarget({ config: null });
    await expect(persistAutoSyncToggle(disconnected.target, initial, true)).rejects.toThrow(/同步连接已断开/);
    expect(disconnected.saveSyncConfig).not.toHaveBeenCalled();

    for (const override of [
      { provider: 'gitlab' as const },
      { repoId: '2' },
      { owner: 'someone-else' },
      { repo: 'other-repo' },
      { branch: 'dev' },
      { createdAt: '2027-01-01T00:00:00.000Z' }
    ]) {
      const state = makeTarget({ config: makeConfig(override) });
      await expect(persistAutoSyncToggle(state.target, initial, true)).rejects.toThrow(/同步连接已变更/);
      expect(state.saveSyncConfig).not.toHaveBeenCalled();
    }
  });

  it('同一绑定的令牌轮换不算绑定变化，开关可安全写回最新配置', async () => {
    const initial = makeConfig();
    const rotated = makeConfig({
      token: 'ghu-token-2',
      refreshToken: 'ghr-refresh-2',
      passphrase: 'pass-2',
      encryption: false
    });
    expect(isSameSyncBinding(rotated, initial)).toBe(true);
    const state = makeTarget({ config: rotated });
    await persistAutoSyncToggle(state.target, initial, false);
    expect(state.getConfig()).toEqual({ ...rotated, autoSync: false });
  });
});
