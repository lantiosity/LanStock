import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server/app';
import { GitServiceError } from '../../server/git';
import { GITHUB_APP_INSTALL_URL, type GitOAuthService } from '../../server/oauth';
import type {
  GitOAuthPollResponse,
  GitOAuthRefreshResponse,
  GitOAuthStartResponse,
  GitOAuthStatusResponse
} from '../../shared/contracts';

const openServers: Server[] = [];

async function startApp(options: CreateAppOptions = {}) {
  const app = createApp({ staticDir: 'missing-static-dir-for-oauth-routes', ...options });
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    request: (pathname: string, init: RequestInit = {}) => fetch(`${baseUrl}${pathname}`, { redirect: 'manual', ...init })
  };
}

function postJson(request: (pathname: string, init?: RequestInit) => Promise<Response>, pathname: string, body: unknown) {
  return request(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function fakeStatus(): GitOAuthStatusResponse {
  return {
    providers: {
      github: { enabled: true, customizable: true, installUrl: GITHUB_APP_INSTALL_URL },
      gitee: { enabled: false, customizable: false },
      gitlab: { enabled: true, customizable: true }
    }
  };
}

function makeFakeOAuth(overrides: Partial<GitOAuthService> = {}) {
  const calls: Array<{ method: 'start' | 'poll' | 'refresh'; request: unknown }> = [];
  const startResponse: GitOAuthStartResponse = {
    provider: 'github',
    deviceCode: 'device-code-1',
    userCode: 'ABCD-EFGH',
    verificationUri: 'https://github.com/login/device',
    verificationUriComplete: null,
    expiresIn: 900,
    interval: 5
  };
  const pollResponse: GitOAuthPollResponse = { status: 'pending' };
  const refreshResponse: GitOAuthRefreshResponse = {
    token: 'refreshed-access-token',
    refreshToken: 'refreshed-refresh-token',
    expiresIn: 28_800,
    refreshTokenExpiresIn: 15_811_200
  };
  const service: GitOAuthService = {
    status: () => fakeStatus(),
    start: async (request) => {
      calls.push({ method: 'start', request });
      return startResponse;
    },
    poll: async (request) => {
      calls.push({ method: 'poll', request });
      return pollResponse;
    },
    refresh: async (request) => {
      calls.push({ method: 'refresh', request });
      return refreshResponse;
    },
    ...overrides
  };
  return { service, calls, startResponse, refreshResponse };
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

describe('GET /api/git/oauth/status 与 POST /api/git/oauth/* 路由', () => {
  it('status 返回各平台是否可用；start / poll / refresh 将请求体原样转发给 OAuth 服务', async () => {
    const fake = makeFakeOAuth();
    const { request } = await startApp({ oauth: fake.service });

    const status = await request('/api/git/oauth/status');
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toEqual(fakeStatus());

    const started = await postJson(request, '/api/git/oauth/start', { provider: 'github', clientId: 'runtime-client-id-123' });
    expect(started.status).toBe(200);
    await expect(started.json()).resolves.toEqual(fake.startResponse);

    const polled = await postJson(request, '/api/git/oauth/poll', {
      provider: 'gitlab',
      deviceCode: 'device-code-1',
      clientId: 'runtime-client-id-123'
    });
    expect(polled.status).toBe(200);
    await expect(polled.json()).resolves.toEqual({ status: 'pending' });

    const refreshed = await postJson(request, '/api/git/oauth/refresh', {
      provider: 'github',
      refreshToken: 'refresh-token-1',
      clientId: 'runtime-client-id-123'
    });
    expect(refreshed.status).toBe(200);
    await expect(refreshed.json()).resolves.toEqual(fake.refreshResponse);

    expect(fake.calls).toEqual([
      { method: 'start', request: { provider: 'github', clientId: 'runtime-client-id-123' } },
      { method: 'poll', request: { provider: 'gitlab', deviceCode: 'device-code-1', clientId: 'runtime-client-id-123' } },
      {
        method: 'refresh',
        request: { provider: 'github', refreshToken: 'refresh-token-1', clientId: 'runtime-client-id-123' }
      }
    ]);
  });

  it('未注入 oauth 服务时使用真实 OAuth 服务与 oauthClientIds；状态不泄露 Client ID', async () => {
    const { request } = await startApp({
      oauthClientIds: { github: 'github-client-id-123456' }
    });
    const status = await request('/api/git/oauth/status');
    expect(status.status).toBe(200);
    const text = await status.text();
    expect(JSON.parse(text)).toEqual({
      providers: {
        github: { enabled: true, customizable: false },
        gitee: { enabled: false, customizable: false },
        gitlab: { enabled: true, customizable: true }
      }
    });
    expect(text).not.toContain('github-client-id-123456');
    expect(text).not.toContain('Iv23li54BRuqUgV8BknB');
    expect(text).not.toContain('8def0eb7feb6fe1e04aede3dbb311a9a761b99e86e63c61089c1fe3fc00a20a2');
  });

  it('OAuth 服务抛出的 GitServiceError 映射为对应的 HTTP 状态与错误码（含未配置 503 与过期 401）', async () => {
    const fake = makeFakeOAuth({
      start: async () => {
        throw new GitServiceError(503, 'OAUTH_NOT_CONFIGURED', 'GitHub 直接登录授权暂未配置 OAuth Client ID');
      },
      poll: async () => {
        throw new GitServiceError(502, 'UPSTREAM', 'GitHub 授权未完成，请重新发起登录授权');
      },
      refresh: async () => {
        throw new GitServiceError(401, 'AUTH', 'GitHub 授权已过期或被撤销，请重新授权登录');
      }
    });
    const { request } = await startApp({ oauth: fake.service });

    const start = await postJson(request, '/api/git/oauth/start', { provider: 'github' });
    expect(start.status).toBe(503);
    await expect(start.json()).resolves.toEqual({
      error: { code: 'OAUTH_NOT_CONFIGURED', message: 'GitHub 直接登录授权暂未配置 OAuth Client ID' }
    });

    const poll = await postJson(request, '/api/git/oauth/poll', { provider: 'github', deviceCode: 'd' });
    expect(poll.status).toBe(502);
    await expect(poll.json()).resolves.toEqual({
      error: { code: 'UPSTREAM', message: 'GitHub 授权未完成，请重新发起登录授权' }
    });

    const refresh = await postJson(request, '/api/git/oauth/refresh', { provider: 'github', refreshToken: 'expired-refresh-token' });
    expect(refresh.status).toBe(401);
    await expect(refresh.json()).resolves.toEqual({
      error: { code: 'AUTH', message: 'GitHub 授权已过期或被撤销，请重新授权登录' }
    });
  });

  it('非对象 / 非法 JSON / 空请求体的 POST 返回 400，未知 OAuth 路径返回 404', async () => {
    const fake = makeFakeOAuth();
    const { request } = await startApp({ oauth: fake.service });
    const arrayBody = await postJson(request, '/api/git/oauth/start', ['github']);
    expect(arrayBody.status).toBe(400);
    await expect(arrayBody.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } });

    const invalidJson = await request('/api/git/oauth/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"provider":'
    });
    expect(invalidJson.status).toBe(400);
    await expect(invalidJson.json()).resolves.toEqual({
      error: { code: 'BAD_REQUEST', message: '请求体不是有效的 JSON' }
    });

    const nonObjectBody = await request('/api/git/oauth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'provider=github'
    });
    expect(nonObjectBody.status).toBe(400);
    await expect(nonObjectBody.json()).resolves.toEqual({
      error: { code: 'BAD_REQUEST', message: '请求体必须为 JSON 对象（请设置 Content-Type: application/json）' }
    });

    const missing = await postJson(request, '/api/git/oauth/unknown', {});
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: { code: 'NOT_FOUND', message: '请求的接口不存在' } });
  });

  it('桌面 apiToken 保护同样覆盖 OAuth 路由', async () => {
    const fake = makeFakeOAuth();
    const { request } = await startApp({ oauth: fake.service, apiToken: 'desktop-secret-token' });
    const forbidden = await request('/api/git/oauth/status');
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({ error: { code: 'FORBIDDEN' } });

    const allowed = await request('/api/git/oauth/status', { headers: { 'X-LanStock-Client': 'desktop-secret-token' } });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toEqual(fakeStatus());
  });
});
