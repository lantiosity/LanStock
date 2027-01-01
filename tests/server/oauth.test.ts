import { describe, expect, it } from 'vitest';
import type { GitFetchLike } from '../../server/git';
import {
  BUILT_IN_OAUTH_CLIENT_IDS,
  GITHUB_APP_INSTALL_URL,
  oauthClientIdsFromEnv,
  createGitOAuthService,
  type GitOAuthServiceOptions
} from '../../server/oauth';

type FetchCall = { url: string; init?: RequestInit };

function makeFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const calls: FetchCall[] = [];
  const impl: GitFetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const GITHUB_CLIENT_ID = 'github-client-id-123456';
const GITLAB_CLIENT_ID = 'gitlab-client-id-123456';

/** 旧用例默认关闭内置值，避免调用真实发布默认；内置默认由独立用例覆盖。 */
function makeService(options: GitOAuthServiceOptions = {}) {
  return createGitOAuthService({ builtInClientIds: {}, ...options });
}

function startBody(call: FetchCall): URLSearchParams {
  return new URLSearchParams(String(call.init?.body ?? ''));
}

function headersOf(call: FetchCall): Record<string, string> {
  return (call.init?.headers ?? {}) as Record<string, string>;
}

async function catchOAuthError(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    return error as { name: string; status: number; code: string; message: string };
  }
  throw new Error('Expected function to reject');
}

describe('OAuth 设备授权服务：状态与配置', () => {
  it('status 只暴露启用/可自定义状态，不泄露 Client ID 本身，Gitee 始终不可用', () => {
    const service = makeService({ clientIds: { github: GITHUB_CLIENT_ID } });
    const status = service.status();
    expect(status).toEqual({
      providers: {
        github: { enabled: true, customizable: false },
        gitee: { enabled: false, customizable: false },
        gitlab: { enabled: false, customizable: true }
      }
    });
    expect(JSON.stringify(status)).not.toContain(GITHUB_CLIENT_ID);
    expect(makeService().status().providers).toEqual({
      github: { enabled: false, customizable: true },
      gitee: { enabled: false, customizable: false },
      gitlab: { enabled: false, customizable: true }
    });
  });

  it('oauthClientIdsFromEnv 只读取非空的 GitHub / GitLab Client ID 并 trim', () => {
    expect(
      oauthClientIdsFromEnv({
        LANSTOCK_GITHUB_OAUTH_CLIENT_ID: '  github-client-id-123456  ',
        LANSTOCK_GITLAB_OAUTH_CLIENT_ID: '   ',
        LANSTOCK_GITEE_OAUTH_CLIENT_ID: 'ignored'
      })
    ).toEqual({ github: 'github-client-id-123456' });
    expect(oauthClientIdsFromEnv({})).toEqual({});
  });

  it('无效的已配置 Client ID 不会让 status 显示为已启用', () => {
    const service = makeService({ clientIds: { github: 'short', gitlab: 'bad id with spaces' } });
    expect(service.status().providers.github.enabled).toBe(false);
    expect(service.status().providers.gitlab.enabled).toBe(false);
  });
});

describe('OAuth 设备授权服务：开始授权', () => {
  it('GitHub App 设备授权：POST github.com/login/device/code，只发送 client_id（不请求 repo scope）并返回规范化字段', async () => {
    const { impl, calls } = makeFetch(() =>
      jsonResponse({
        device_code: 'device-code-123',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5
      })
    );
    const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    const result = await service.start({ provider: 'github' });
    expect(result).toEqual({
      provider: 'github',
      deviceCode: 'device-code-123',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      verificationUriComplete: null,
      expiresIn: 900,
      interval: 5
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://github.com/login/device/code');
    expect(calls[0].init?.method).toBe('POST');
    expect(headersOf(calls[0])['Accept']).toBe('application/json');
    expect(headersOf(calls[0])['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(headersOf(calls[0])['User-Agent']).toBe('LanStock/0.2.1');
    expect(startBody(calls[0]).get('client_id')).toBe(GITHUB_CLIENT_ID);
    expect(startBody(calls[0]).has('scope')).toBe(false);
    expect(startBody(calls[0]).toString()).not.toContain('repo');
    expect(startBody(calls[0]).toString()).not.toContain('client_secret');
  });

  it('GitLab 设备授权：POST gitlab.com/oauth/authorize_device，scope=api，并规范化 complete URL', async () => {
    const { impl, calls } = makeFetch(() =>
      jsonResponse({
        device_code: 'gl-device-code',
        user_code: '0A44L90H',
        verification_uri: 'https://gitlab.com/oauth/device',
        verification_uri_complete: 'https://gitlab.com/oauth/device?user_code=0A44L90H',
        expires_in: 300,
        interval: 5
      })
    );
    const service = makeService({ fetchImpl: impl, clientIds: { gitlab: GITLAB_CLIENT_ID } });
    const result = await service.start({ provider: 'gitlab' });
    expect(result).toMatchObject({
      provider: 'gitlab',
      deviceCode: 'gl-device-code',
      userCode: '0A44L90H',
      verificationUri: 'https://gitlab.com/oauth/device',
      verificationUriComplete: 'https://gitlab.com/oauth/device?user_code=0A44L90H',
      expiresIn: 300,
      interval: 5
    });
    expect(calls[0].url).toBe('https://gitlab.com/oauth/authorize_device');
    expect(startBody(calls[0]).get('client_id')).toBe(GITLAB_CLIENT_ID);
    expect(startBody(calls[0]).get('scope')).toBe('api');
  });

  it('服务端未配置时使用请求里的公开 Client ID；服务端配置优先于请求', async () => {
    const { impl, calls } = makeFetch(() =>
      jsonResponse({
        device_code: 'd',
        user_code: 'U',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5
      })
    );
    const runtimeService = makeService({ fetchImpl: impl });
    await runtimeService.start({ provider: 'github', clientId: 'runtime-client-id-12345' });
    expect(startBody(calls[0]).get('client_id')).toBe('runtime-client-id-12345');

    const envService = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    await envService.start({ provider: 'github', clientId: 'runtime-client-id-12345' });
    expect(startBody(calls[1]).get('client_id')).toBe(GITHUB_CLIENT_ID);
  });

  it('expires_in / interval 缺失或非法时使用安全默认值并限制上界', async () => {
    const { impl } = makeFetch(() =>
      jsonResponse({
        device_code: 'd',
        user_code: 'U',
        verification_uri: 'https://github.com/login/device',
        expires_in: 999999999,
        interval: 0
      })
    );
    const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    const result = await service.start({ provider: 'github' });
    expect(result.expiresIn).toBe(86_400);
    expect(result.interval).toBe(5);
  });

  it('缺少或非法 Client ID、非对象请求、Gitee 或未知 provider 返回清晰中文错误且不发请求', async () => {
    const { impl, calls } = makeFetch(() => jsonResponse({}));
    const service = makeService({ fetchImpl: impl });
    const cases: Array<[unknown, number, string, RegExp]> = [
      [{ provider: 'github' }, 503, 'OAUTH_NOT_CONFIGURED', /未配置 OAuth Client ID/],
      [{ provider: 'gitlab', clientId: 'short' }, 400, 'BAD_REQUEST', /Client ID 格式不正确/],
      [{ provider: 'gitee', clientId: GITHUB_CLIENT_ID }, 400, 'BAD_REQUEST', /Gitee 暂不支持/],
      [{ provider: 'svn' }, 400, 'BAD_REQUEST', /仅支持 github、gitee 或 gitlab/],
      [{}, 400, 'BAD_REQUEST', /缺少 Git 平台 provider/],
      [null, 400, 'BAD_REQUEST', /必须为对象/],
      [['github'], 400, 'BAD_REQUEST', /必须为对象/],
      [{ provider: 'github', clientId: 123 }, 400, 'BAD_REQUEST', /必须为字符串/]
    ];
    for (const [request, status, code, message] of cases) {
      const error = await catchOAuthError(() => service.start(request));
      expect(error.status, JSON.stringify(request)).toBe(status);
      expect(error.code, JSON.stringify(request)).toBe(code);
      expect(error.message, JSON.stringify(request)).toMatch(message);
    }
    expect(calls).toHaveLength(0);
  });

  it('上游返回无效验证地址、缺失字段或非 JSON 时映射为 UPSTREAM，不透传响应体', async () => {
    const badUrls = [
      'https://evil.example/device',
      'http://github.com/login/device',
      'https://github.com.evil.example/login/device'
    ];
    for (const verificationUri of badUrls) {
      const { impl } = makeFetch(() =>
        jsonResponse({ device_code: 'd', user_code: 'U', verification_uri: verificationUri, expires_in: 900, interval: 5 })
      );
      const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
      const error = await catchOAuthError(() => service.start({ provider: 'github' }));
      expect(error.status).toBe(502);
      expect(error.code).toBe('UPSTREAM');
      expect(error.message).toContain('无效的授权页面地址');
      expect(error.message).not.toContain('evil.example');
    }

    for (const response of [
      jsonResponse({ device_code: 'd', verification_uri: 'https://github.com/login/device' }),
      new Response('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
    ]) {
      const { impl } = makeFetch(() => response);
      const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
      const error = await catchOAuthError(() => service.start({ provider: 'github' }));
      expect(error.status).toBe(502);
      expect(error.code).toBe('UPSTREAM');
    }
  });
});

describe('OAuth 设备授权服务：轮询令牌', () => {
  it('GitHub 轮询：pending、slow_down、success 的请求与响应映射', async () => {
    const responses = [
      jsonResponse({ error: 'authorization_pending', error_description: 'waiting' }),
      jsonResponse({ error: 'slow_down', interval: 12 }),
      jsonResponse({ error: 'slow_down' }),
      jsonResponse({ access_token: 'oauth-access-token-value', token_type: 'bearer', scope: 'repo' })
    ];
    const { impl, calls } = makeFetch(() => responses.shift()!);
    const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    await expect(service.poll({ provider: 'github', deviceCode: 'device-code-123' })).resolves.toEqual({ status: 'pending' });
    await expect(service.poll({ provider: 'github', deviceCode: 'device-code-123' })).resolves.toEqual({ status: 'slow_down', interval: 12 });
    await expect(service.poll({ provider: 'github', deviceCode: 'device-code-123' })).resolves.toEqual({ status: 'slow_down', interval: 5 });
    await expect(service.poll({ provider: 'github', deviceCode: 'device-code-123' })).resolves.toEqual({
      status: 'success',
      token: 'oauth-access-token-value'
    });
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.url).toBe('https://github.com/login/oauth/access_token');
      const form = startBody(call);
      expect(form.get('client_id')).toBe(GITHUB_CLIENT_ID);
      expect(form.get('device_code')).toBe('device-code-123');
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
      expect(form.toString()).not.toContain('client_secret');
    }
  });

  it('GitLab 轮询：POST gitlab.com/oauth/token；兼容 HTTP 400 承载的 OAuth 错误体', async () => {
    const responses = [
      jsonResponse({ error: 'authorization_pending' }, 400),
      jsonResponse({ access_token: 'gl-oauth-token', token_type: 'Bearer', scope: 'api' })
    ];
    const { impl, calls } = makeFetch(() => responses.shift()!);
    const service = makeService({ fetchImpl: impl, clientIds: { gitlab: GITLAB_CLIENT_ID } });
    await expect(service.poll({ provider: 'gitlab', deviceCode: 'gl-device-code' })).resolves.toEqual({ status: 'pending' });
    await expect(service.poll({ provider: 'gitlab', deviceCode: 'gl-device-code' })).resolves.toEqual({
      status: 'success',
      token: 'gl-oauth-token'
    });
    expect(calls[0].url).toBe('https://gitlab.com/oauth/token');
    expect(startBody(calls[0]).get('client_id')).toBe(GITLAB_CLIENT_ID);
    expect(startBody(calls[0]).get('device_code')).toBe('gl-device-code');
    expect(startBody(calls[0]).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
  });

  it('expired_token 与 access_denied 映射为终态，未知 OAuth 错误映射为通用 UPSTREAM 且不泄露内部信息', async () => {
    const responses = [
      jsonResponse({ error: 'expired_token' }),
      jsonResponse({ error: 'access_denied' }, 400),
      jsonResponse({ error: 'device_flow_disabled', error_description: 'client secret / device code leak' }, 400)
    ];
    const { impl } = makeFetch(() => responses.shift()!);
    const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    await expect(service.poll({ provider: 'github', deviceCode: 'dev-1' })).resolves.toEqual({ status: 'expired' });
    await expect(service.poll({ provider: 'github', deviceCode: 'dev-2' })).resolves.toEqual({ status: 'denied' });
    const error = await catchOAuthError(() => service.poll({ provider: 'github', deviceCode: 'dev-3' }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('UPSTREAM');
    expect(error.message).toContain('授权未完成');
    expect(error.message).not.toContain('device_flow_disabled');
    expect(error.message).not.toContain('leak');
    expect(error.message).not.toContain('dev-3');
  });

  it('轮询请求校验：缺少/非法 deviceCode、未配置 Client ID、Gitee 均拒绝且不发请求', async () => {
    const { impl, calls } = makeFetch(() => jsonResponse({}));
    const configured = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    const cases: Array<[unknown, number, string, RegExp]> = [
      [{ provider: 'github' }, 400, 'BAD_REQUEST', /缺少设备授权码/],
      [{ provider: 'github', deviceCode: '   ' }, 400, 'BAD_REQUEST', /缺少设备授权码/],
      [{ provider: 'github', deviceCode: 42 }, 400, 'BAD_REQUEST', /缺少设备授权码/],
      [{ provider: 'github', deviceCode: 'x'.repeat(4097) }, 400, 'BAD_REQUEST', /过长/],
      [{ provider: 'gitee', deviceCode: 'd' }, 400, 'BAD_REQUEST', /Gitee 暂不支持/],
      [{ provider: 'gitlab', deviceCode: 'd' }, 503, 'OAUTH_NOT_CONFIGURED', /未配置 OAuth Client ID/]
    ];
    for (const [request, status, code, message] of cases) {
      const error = await catchOAuthError(() => configured.poll(request));
      expect(error.status).toBe(status);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(message);
    }
    expect(calls).toHaveLength(0);
  });

  it('请求中的 Client ID 用于轮询，与服务端配置的优先级一致', async () => {
    const { impl, calls } = makeFetch(() => jsonResponse({ error: 'authorization_pending' }));
    const runtimeService = makeService({ fetchImpl: impl });
    await runtimeService.poll({ provider: 'github', deviceCode: 'd', clientId: 'runtime-client-id-12345' });
    expect(startBody(calls[0]).get('client_id')).toBe('runtime-client-id-12345');

    const envService = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
    await envService.poll({ provider: 'github', deviceCode: 'd', clientId: 'runtime-client-id-12345' });
    expect(startBody(calls[1]).get('client_id')).toBe(GITHUB_CLIENT_ID);
  });
});

describe('OAuth 设备授权服务：网络、超时与上游错误', () => {
  it('网络异常与超时映射为 502 NETWORK，不泄露底层异常文本', async () => {
    const networkService = makeService({
      fetchImpl: async () => {
        throw new TypeError('socket secret-token-value failed');
      },
      clientIds: { github: GITHUB_CLIENT_ID }
    });
    const networkError = await catchOAuthError(() => networkService.start({ provider: 'github' }));
    expect(networkError.status).toBe(502);
    expect(networkError.code).toBe('NETWORK');
    expect(networkError.message).toContain('无法连接 GitHub 授权服务');
    expect(networkError.message).not.toContain('socket secret-token-value');

    const timeoutService = makeService({
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      clientIds: { github: GITHUB_CLIENT_ID },
      timeoutMs: 25
    });
    const timeoutError = await catchOAuthError(() => timeoutService.start({ provider: 'github' }));
    expect(timeoutError.status).toBe(502);
    expect(timeoutError.code).toBe('NETWORK');
    expect(timeoutError.message).toContain('超时');
  });

  it('上游 HTTP 429 / 500 映射为统一中文错误', async () => {
    for (const [status, code, message] of [
      [429, 'RATE_LIMIT', /请求过于频繁/],
      [500, 'UPSTREAM', /HTTP 500/]
    ] as const) {
      const { impl } = makeFetch(() => jsonResponse({ error: 'server_error', error_description: 'raw upstream body' }, status));
      const service = makeService({ fetchImpl: impl, clientIds: { github: GITHUB_CLIENT_ID } });
      const error = await catchOAuthError(() => service.start({ provider: 'github' }));
      expect(error.status).toBe(status === 429 ? 429 : 502);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(message);
      expect(error.message).not.toContain('raw upstream body');
    }
  });
});

describe('OAuth 设备授权服务：内置默认、自定义入口与刷新令牌', () => {
  it('发布默认内置 GitHub App 与 GitLab Client ID，状态不返回 ID 且保留安装入口', () => {
    expect(BUILT_IN_OAUTH_CLIENT_IDS.github).toBe('Iv23li54BRuqUgV8BknB');
    expect(BUILT_IN_OAUTH_CLIENT_IDS.gitlab).toBe('8def0eb7feb6fe1e04aede3dbb311a9a761b99e86e63c61089c1fe3fc00a20a2');
    const service = createGitOAuthService();
    const status = service.status();
    expect(status).toEqual({
      providers: {
        github: { enabled: true, customizable: true, installUrl: GITHUB_APP_INSTALL_URL },
        gitee: { enabled: false, customizable: false },
        gitlab: { enabled: true, customizable: true }
      }
    });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(BUILT_IN_OAUTH_CLIENT_IDS.github!);
    expect(serialized).not.toContain(BUILT_IN_OAUTH_CLIENT_IDS.gitlab!);
    expect(serialized).not.toContain('client_secret');
  });

  it('部署配置优先于设备自定义，设备自定义优先于内置默认；GitLab 仍请求 api', async () => {
    const { impl, calls } = makeFetch((url) =>
      jsonResponse({
        device_code: url.includes('gitlab') ? 'gl-device' : 'gh-device',
        user_code: url.includes('gitlab') ? 'GL-CODE' : 'GH-CODE',
        verification_uri: url.includes('gitlab') ? 'https://gitlab.com/oauth/device' : 'https://github.com/login/device',
        expires_in: 900,
        interval: 5
      })
    );
    const builtInService = createGitOAuthService({ fetchImpl: impl });
    await builtInService.start({ provider: 'github' });
    await builtInService.start({ provider: 'gitlab' });
    await builtInService.start({ provider: 'github', clientId: 'runtime-custom-client-id' });

    expect(startBody(calls[0]).get('client_id')).toBe('Iv23li54BRuqUgV8BknB');
    expect(startBody(calls[0]).has('scope')).toBe(false);
    expect(startBody(calls[1]).get('client_id')).toBe('8def0eb7feb6fe1e04aede3dbb311a9a761b99e86e63c61089c1fe3fc00a20a2');
    expect(startBody(calls[1]).get('scope')).toBe('api');
    expect(startBody(calls[2]).get('client_id')).toBe('runtime-custom-client-id');

    const explicitService = createGitOAuthService({
      fetchImpl: impl,
      clientIds: { github: GITHUB_CLIENT_ID, gitlab: GITLAB_CLIENT_ID }
    });
    await explicitService.start({ provider: 'github', clientId: 'runtime-custom-client-id' });
    expect(startBody(calls[3]).get('client_id')).toBe(GITHUB_CLIENT_ID);
    expect(explicitService.status().providers.github).toEqual({ enabled: true, customizable: false });
    expect(explicitService.status().providers.gitlab).toEqual({ enabled: true, customizable: false });
    expect(explicitService.status().providers.github.installUrl).toBeUndefined();
  });

  it('显式部署配置非法时不回退到内置默认；设备自定义非法时也不回退', async () => {
    const { impl, calls } = makeFetch(() => jsonResponse({}));
    const invalidExplicit = createGitOAuthService({
      fetchImpl: impl,
      clientIds: { github: 'bad id with spaces' }
    });
    expect(invalidExplicit.status().providers.github).toEqual({ enabled: false, customizable: false });
    const explicitError = await catchOAuthError(() => invalidExplicit.start({ provider: 'github' }));
    expect(explicitError.status).toBe(400);
    expect(explicitError.message).toContain('Client ID 格式不正确');

    const builtInService = createGitOAuthService({ fetchImpl: impl });
    const runtimeError = await catchOAuthError(() => builtInService.start({ provider: 'github', clientId: 'short' }));
    expect(runtimeError.status).toBe(400);
    expect(runtimeError.message).toContain('Client ID 格式不正确');
    expect(calls).toHaveLength(0);
  });

  it('GitHub App 轮询返回刷新令牌与有效期元数据，缺失或非法有效期时忽略', async () => {
    const responses = [
      jsonResponse({
        access_token: 'ghu-new-access-token',
        token_type: 'bearer',
        expires_in: 28800,
        refresh_token: 'ghr-new-refresh-token',
        refresh_token_expires_in: 15811200
      }),
      jsonResponse({
        access_token: 'ghu-nonexpiring-access-token',
        expires_in: -1,
        refresh_token: '   ',
        refresh_token_expires_in: 'invalid'
      })
    ];
    const { impl } = makeFetch(() => responses.shift()!);
    const service = createGitOAuthService({ fetchImpl: impl });
    await expect(service.poll({ provider: 'github', deviceCode: 'device-code' })).resolves.toEqual({
      status: 'success',
      token: 'ghu-new-access-token',
      expiresIn: 28800,
      refreshToken: 'ghr-new-refresh-token',
      refreshTokenExpiresIn: 15811200
    });
    await expect(service.poll({ provider: 'github', deviceCode: 'device-code' })).resolves.toEqual({
      status: 'success',
      token: 'ghu-nonexpiring-access-token'
    });
  });

  it('GitHub 刷新：只发送 client_id、refresh_token 与 grant_type，不发送 Client Secret', async () => {
    const { impl, calls } = makeFetch(() =>
      jsonResponse({
        access_token: 'ghu-refreshed-access-token',
        refresh_token: 'ghr-rotated-refresh-token',
        expires_in: 28800,
        refresh_token_expires_in: 15811200,
        token_type: 'bearer'
      })
    );
    const service = createGitOAuthService({ fetchImpl: impl });
    await expect(
      service.refresh({ provider: 'github', refreshToken: 'ghr-old-refresh-token', clientId: 'runtime-custom-client-id' })
    ).resolves.toEqual({
      token: 'ghu-refreshed-access-token',
      refreshToken: 'ghr-rotated-refresh-token',
      expiresIn: 28800,
      refreshTokenExpiresIn: 15811200
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://github.com/login/oauth/access_token');
    expect(calls[0].init?.method).toBe('POST');
    const form = startBody(calls[0]);
    expect(form.get('client_id')).toBe('runtime-custom-client-id');
    expect(form.get('refresh_token')).toBe('ghr-old-refresh-token');
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.has('scope')).toBe(false);
    expect(form.has('client_secret')).toBe(false);
  });

  it('GitLab 刷新：使用 GitLab OAuth token 端点与公开 Client ID，支持令牌轮换', async () => {
    const { impl, calls } = makeFetch(() =>
      jsonResponse({
        access_token: 'gl-access-new',
        refresh_token: 'gl-refresh-new',
        expires_in: 7200,
        refresh_token_expires_in: 2_592_000
      })
    );
    const service = makeService({ fetchImpl: impl, clientIds: { gitlab: GITLAB_CLIENT_ID } });
    await expect(
      service.refresh({ provider: 'gitlab', refreshToken: 'gl-refresh-old' })
    ).resolves.toEqual({
      token: 'gl-access-new',
      refreshToken: 'gl-refresh-new',
      expiresIn: 7200,
      refreshTokenExpiresIn: 2_592_000
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://gitlab.com/oauth/token');
    const form = startBody(calls[0]);
    expect(form.get('client_id')).toBe(GITLAB_CLIENT_ID);
    expect(form.get('refresh_token')).toBe('gl-refresh-old');
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.has('client_secret')).toBe(false);
  });

  it('刷新令牌过期/拒绝映射为 401 AUTH，未知错误为 502 UPSTREAM，不透传上游错误或令牌', async () => {
    const responses = [
      jsonResponse({ error: 'bad_refresh_token', error_description: 'secret-refresh-token-detail' }, 400),
      jsonResponse({ error: 'invalid_grant' }, 400),
      jsonResponse({ error: 'temporarily_unavailable', error_description: 'raw upstream body' }, 500)
    ];
    const { impl, calls } = makeFetch(() => responses.shift()!);
    const service = createGitOAuthService({ fetchImpl: impl });
    for (const [index, status, code, message] of [
      [0, 401, 'AUTH', /授权已过期或被撤销/],
      [1, 401, 'AUTH', /授权已过期或被撤销/],
      [2, 502, 'UPSTREAM', /授权续期失败/]
    ] as const) {
      const error = await catchOAuthError(() =>
        service.refresh({ provider: 'github', refreshToken: 'secret-refresh-token-value' })
      );
      expect(error.status, `case ${index}`).toBe(status);
      expect(error.code, `case ${index}`).toBe(code);
      expect(error.message).toMatch(message);
      expect(error.message).not.toContain('secret-refresh-token-value');
      expect(error.message).not.toContain('secret-refresh-token-detail');
      expect(error.message).not.toContain('raw upstream body');
      expect(error.message).not.toContain('temporarily_unavailable');
    }
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      const form = startBody(call);
      expect(form.get('client_id')).toBe('Iv23li54BRuqUgV8BknB');
      expect(form.has('client_secret')).toBe(false);
    }
  });

  it('刷新请求校验：非法 refreshToken、Gitee 与非对象请求均拒绝且不发请求', async () => {
    const { impl, calls } = makeFetch(() => jsonResponse({}));
    const service = createGitOAuthService({ fetchImpl: impl });
    const cases: Array<[unknown, number, RegExp]> = [
      [{ provider: 'github' }, 400, /缺少刷新令牌/],
      [{ provider: 'github', refreshToken: '   ' }, 400, /缺少刷新令牌/],
      [{ provider: 'github', refreshToken: 123 }, 400, /缺少刷新令牌/],
      [{ provider: 'github', refreshToken: 'x'.repeat(4097) }, 400, /过长/],
      [{ provider: 'gitee', refreshToken: 'gitee-refresh-token' }, 400, /Gitee 暂不支持/],
      [null, 400, /必须为对象/],
      [{ provider: 'github', refreshToken: 'valid-refresh-token', clientId: 'short' }, 400, /Client ID 格式不正确/]
    ];
    for (const [request, status, message] of cases) {
      const error = await catchOAuthError(() => service.refresh(request));
      expect(error.status, JSON.stringify(request)).toBe(status);
      expect(error.message, JSON.stringify(request)).toMatch(message);
    }
    expect(calls).toHaveLength(0);
  });
});
