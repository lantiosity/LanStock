import type { Page, Route } from '@playwright/test';

export type FakeGitRemote = ReturnType<typeof createFakeGitRemote>;

/**
 * 浏览器层模拟 /api/git/* 代理：共享一个内存“私有仓库”，用于端到端验证多设备同步 UI 与客户端加密/合并逻辑。
 * 真实服务端代理的请求形状、错误映射与静态路由由 tests/server 下的单元测试覆盖。
 */
export function createFakeGitRemote() {
  const state = {
    repoCreated: false,
    repoName: '',
    exists: false,
    version: 1,
    content: '',
    verifyCalls: 0,
    createCalls: 0,
    getFileCalls: 0,
    putFileCalls: 0,
    assetGetCalls: 0,
    assetPutCalls: 0,
    assetBatchPutCalls: 0,
    batchCommitCounter: 0,
    assets: new Map<string, { content: string; version: number }>(),
    lastIdentity: null as { name: string; email: string } | null
  };
  const VALID_TOKEN = 'ghp_e2e_valid_token';

  const repoInfo = (name: string) => ({
    provider: 'github',
    id: 'repo-e2e-1',
    owner: 'lan-dev',
    name,
    fullName: `lan-dev/${name}`,
    branch: 'main',
    url: `https://github.com/lan-dev/${name}`,
    private: true,
    description: ''
  });

  async function handle(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    let body: Record<string, unknown>;
    try {
      body = (request.postDataJSON() as Record<string, unknown>) ?? {};
    } catch {
      body = {};
    }
    const json = (status: number, data: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

    if (url.pathname.endsWith('/api/git/verify')) {
      state.verifyCalls++;
      if (body.token !== VALID_TOKEN) {
        return json(401, { error: { code: 'AUTH', message: '访问令牌无效或已过期，请重新生成令牌后再试' } });
      }
      return json(200, {
        account: {
          provider: 'github',
          login: 'lan-dev',
          name: 'Lan Dev',
          avatarUrl: '',
          htmlUrl: 'https://github.com/lan-dev'
        }
      });
    }

    if (body.token !== VALID_TOKEN) {
      return json(401, { error: { code: 'AUTH', message: '访问令牌无效或已过期，请重新生成令牌后再试' } });
    }

    if (url.pathname.endsWith('/api/git/repo/create')) {
      state.createCalls++;
      if (state.repoCreated) {
        return json(409, { error: { code: 'CONFLICT', message: '同名仓库已存在，可直接绑定已有仓库' } });
      }
      state.repoCreated = true;
      state.repoName = String(body.name ?? '');
      return json(200, { repo: repoInfo(state.repoName) });
    }

    if (url.pathname.endsWith('/api/git/repo/get')) {
      if (!state.repoCreated || body.owner !== 'lan-dev' || body.repo !== state.repoName) {
        return json(404, { error: { code: 'NOT_FOUND', message: '未找到仓库，请检查路径与访问权限' } });
      }
      return json(200, { repo: repoInfo(state.repoName) });
    }

    if (url.pathname.endsWith('/api/git/file/get')) {
      const path = typeof body.path === 'string' ? body.path : '';
      if (path.startsWith('lanstock-images/')) {
        state.assetGetCalls++;
        const asset = state.assets.get(path);
        return json(200, {
          file: asset
            ? {
                exists: true,
                content: asset.content,
                version: String(asset.version),
                revision: String(asset.version)
              }
            : { exists: false, content: null, version: null, revision: null }
        });
      }
      state.getFileCalls++;
      return json(200, {
        file: {
          exists: state.exists,
          content: state.exists ? state.content : null,
          version: state.exists ? String(state.version) : null,
          revision: state.exists ? String(state.version) : null
        }
      });
    }

    if (url.pathname.endsWith('/api/git/file/put')) {
      const path = typeof body.path === 'string' ? body.path : '';
      const identity =
        body.identity && typeof body.identity === 'object'
          ? {
              name: String((body.identity as Record<string, unknown>).name ?? ''),
              email: String((body.identity as Record<string, unknown>).email ?? '')
            }
          : null;
      if (path.startsWith('lanstock-images/')) {
        state.assetPutCalls++;
        state.lastIdentity = identity;
        const asset = state.assets.get(path);
        const currentVersion = asset ? String(asset.version) : null;
        if (currentVersion !== (body.version ?? null)) {
          return json(409, { error: { code: 'CONFLICT', message: '主图资产已被其他设备更新，请重试' } });
        }
        const next = {
          content: Buffer.from(String(body.contentBase64 ?? ''), 'base64').toString('utf8'),
          version: (asset?.version ?? 0) + 1
        };
        state.assets.set(path, next);
        return json(200, {
          version: String(next.version),
          revision: String(next.version),
          commit: `asset-${next.version}`
        });
      }
      state.putFileCalls++;
      state.lastIdentity = identity;
      const currentVersion = state.exists ? String(state.version) : null;
      if (currentVersion !== (body.version ?? null)) {
        return json(409, { error: { code: 'CONFLICT', message: '同步文件已被其他设备更新，请重试' } });
      }
      state.exists = true;
      state.content = Buffer.from(String(body.contentBase64 ?? ''), 'base64').toString('utf8');
      state.version++;
      return json(200, {
        version: String(state.version),
        revision: String(state.version),
        commit: `commit-${state.version}`
      });
    }

    if (url.pathname.endsWith('/api/git/files/put')) {
      const files = Array.isArray(body.files) ? (body.files as Array<Record<string, unknown>>) : [];
      const identity =
        body.identity && typeof body.identity === 'object'
          ? {
              name: String((body.identity as Record<string, unknown>).name ?? ''),
              email: String((body.identity as Record<string, unknown>).email ?? '')
            }
          : null;
      const created: string[] = [];
      const existing: string[] = [];
      for (const file of files) {
        const path = typeof file.path === 'string' ? file.path : '';
        if (!path.startsWith('lanstock-images/')) {
          return json(400, { error: { code: 'BAD_REQUEST', message: '模拟批量提交仅支持主图资产' } });
        }
        if (state.assets.has(path)) {
          existing.push(path);
          continue;
        }
        state.assets.set(path, {
          content: Buffer.from(String(file.contentBase64 ?? ''), 'base64').toString('utf8'),
          version: 1
        });
        created.push(path);
      }
      state.assetPutCalls += created.length;
      if (created.length > 0) {
        state.assetBatchPutCalls++;
        state.batchCommitCounter++;
        state.lastIdentity = identity;
      }
      return json(200, {
        commit: created.length > 0 ? `asset-batch-${state.batchCommitCounter}` : null,
        created,
        existing
      });
    }

    return json(404, { error: { code: 'NOT_FOUND', message: '未知的模拟 Git 接口' } });
  }

  return {
    state,
    handle,
    validToken: VALID_TOKEN,
    async attach(page: Page): Promise<void> {
      await page.route('**/api/git/**', handle);
    }
  };
}
