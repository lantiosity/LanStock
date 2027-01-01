import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GitServiceError,
  createGitService,
  extractGitErrorMessage,
  normalizeGitHubRepo,
  normalizeGitLabRepo,
  normalizeGiteeRepo,
  redactGitSecrets,
  type GitFetchLike,
  type GitService
} from '../../server/git';
import type { GitErrorCode, GitRepoInfo } from '../../shared/contracts';

const GH_TOKEN = 'ghp_LanStockTestToken1234567890abcdef';
const GITEE_TOKEN = 'gitee_test_token_1234567890';
const GL_TOKEN = 'glpat-LanStockTestToken12345';

/* ------------------------------ 测试工具 ------------------------------ */

type RecordedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  rawInit: RequestInit | undefined;
};

function makeGitFetch(handler: (call: RecordedCall, index: number) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const impl: GitFetchLike = async (url, init) => {
    const headers: Record<string, string> = {};
    const raw = init?.headers;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && !(raw instanceof Headers)) {
      for (const [key, value] of Object.entries(raw)) headers[key.toLowerCase()] = String(value);
    }
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
      rawInit: init
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function textResponse(body: string, status: number, contentType = 'text/plain; charset=utf-8'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

async function catchGitError(fn: () => Promise<unknown>): Promise<GitServiceError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof GitServiceError) return error;
    throw error;
  }
  throw new Error('期望抛出 GitServiceError，但没有抛出');
}

function parseJsonBody(call: RecordedCall): any {
  return JSON.parse(call.body ?? 'null');
}

function formBody(call: RecordedCall): URLSearchParams {
  return new URLSearchParams(call.body ?? '');
}

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** 与 GitHub Contents API 的文件 sha 一致：git blob 对象的 SHA-1。 */
function gitBlobSha(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** 模拟站点返回的 base64 内容：每 20 个字符插入换行。 */
function wrapBase64(value: string): string {
  return value.replace(/(.{20})/g, '$1\n');
}

const SAMPLE_TEXT = '{"schemaVersion":1,"items":[{"id":"i1","name":"10kΩ 电阻"}]}\n中文内容 ✓';
const SAMPLE_B64 = base64(SAMPLE_TEXT);
const UPLOAD_TEXT = '{"schemaVersion":1,"generatedAt":"2026-12-28T00:00:00.000Z"}\n';
const UPLOAD_B64 = base64(UPLOAD_TEXT);

/* ------------------------------ 平台响应样例与归一化结果 ------------------------------ */

const githubRepoJson = {
  id: 123456,
  name: 'lanstock-data',
  full_name: 'octo-org/lanstock-data',
  owner: { login: 'octo-org' },
  private: true,
  html_url: 'https://github.com/octo-org/lanstock-data',
  description: 'LanStock 同步仓库',
  default_branch: 'main'
};

const giteeRepoJson = {
  id: 98765,
  owner: { login: 'gitee-user' },
  path: 'lanstock-data',
  name: 'LanStock Data',
  full_name: 'gitee-user/lanstock-data',
  default_branch: 'master',
  html_url: 'https://gitee.com/gitee-user/lanstock-data',
  private: true,
  description: '同步仓库'
};

const gitlabRepoJson = {
  id: 4242,
  path: 'lanstock-data',
  name: 'LanStock Data',
  path_with_namespace: 'group/sub/lanstock-data',
  namespace: { full_path: 'group/sub' },
  default_branch: 'main',
  web_url: 'https://gitlab.com/group/sub/lanstock-data',
  visibility: 'private',
  description: '同步仓库'
};

const ghRepo: GitRepoInfo = normalizeGitHubRepo(githubRepoJson);
const giteeRepo: GitRepoInfo = normalizeGiteeRepo(giteeRepoJson);
const gitlabRepo: GitRepoInfo = normalizeGitLabRepo(gitlabRepoJson);

function gitWith(handler: (call: RecordedCall, index: number) => Response | Promise<Response>) {
  const fetch = makeGitFetch(handler);
  return { git: createGitService(fetch.impl), calls: fetch.calls };
}

/* ========================================================================== */
/* GitHub                                                                     */
/* ========================================================================== */

describe('GitHub provider', () => {
  it('verify：GET https://api.github.com/user，携带 Bearer / vnd.github+json / API 版本 / UA 头并映射账号', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({
        login: 'octocat',
        name: 'The Octocat',
        avatar_url: 'https://avatars.example.com/u/1',
        html_url: 'https://github.com/octocat'
      })
    );

    const result = await git.verify({ provider: 'github', token: `  ${GH_TOKEN}  ` });

    expect(result).toEqual({
      account: {
        provider: 'github',
        login: 'octocat',
        name: 'The Octocat',
        avatarUrl: 'https://avatars.example.com/u/1',
        htmlUrl: 'https://github.com/octocat'
      }
    });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('GET');
    expect(call.url).toBe('https://api.github.com/user');
    expect(call.body).toBeUndefined();
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    expect(call.headers['authorization']).toBe(`Bearer ${GH_TOKEN}`);
    expect(call.headers['accept']).toBe('application/vnd.github+json');
    expect(call.headers['x-github-api-version']).toBe('2022-11-28');
    expect(call.headers['content-type']).toBeUndefined();
    expect(call.rawInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it('verify：name 缺失或为 null 时回退为 login', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ login: 'octocat', name: null, avatar_url: null, html_url: 'https://github.com/octocat' })
    );
    const result = await git.verify({ provider: 'github', token: GH_TOKEN });
    expect(result.account).toEqual({
      provider: 'github',
      login: 'octocat',
      name: 'octocat',
      avatarUrl: '',
      htmlUrl: 'https://github.com/octocat'
    });
  });

  it('createRepo：POST /user/repos，JSON 体为 {name, description, private:true, auto_init:true} 并归一化返回仓库', async () => {
    const { git, calls } = gitWith(() => jsonResponse(githubRepoJson, 201));

    const result = await git.createRepo({
      provider: 'github',
      token: GH_TOKEN,
      name: 'lanstock-data',
      description: 'LanStock 同步仓库'
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://api.github.com/user/repos');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['authorization']).toBe(`Bearer ${GH_TOKEN}`);
    expect(call.headers['accept']).toBe('application/vnd.github+json');
    expect(call.headers['x-github-api-version']).toBe('2022-11-28');
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    expect(parseJsonBody(call)).toEqual({
      name: 'lanstock-data',
      description: 'LanStock 同步仓库',
      private: true,
      auto_init: true
    });

    expect(result.repo).toEqual({
      provider: 'github',
      id: '123456',
      owner: 'octo-org',
      name: 'lanstock-data',
      fullName: 'octo-org/lanstock-data',
      branch: 'main',
      url: 'https://github.com/octo-org/lanstock-data',
      private: true,
      description: 'LanStock 同步仓库'
    });
  });

  it('createRepo：未提供 description 时发送空字符串', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ ...githubRepoJson, description: null }, 201));
    const result = await git.createRepo({ provider: 'github', token: GH_TOKEN, name: '  lanstock-data  ' });
    expect(parseJsonBody(calls[0])).toEqual({
      name: 'lanstock-data',
      description: '',
      private: true,
      auto_init: true
    });
    expect(result.repo.description).toBe('');
  });

  it('createRepo：422 且 errors[].message 为 name already exists -> 409 CONFLICT，提示同名仓库已存在', async () => {
    const { git } = gitWith(() =>
      jsonResponse(
        {
          message: 'Repository creation failed.',
          errors: [
            { resource: 'Repository', code: 'custom', field: 'name', message: 'name already exists on this account' }
          ],
          documentation_url: 'https://docs.github.com/rest/repos/repos#create-a-repository-for-the-authenticated-user'
        },
        422
      )
    );

    const error = await catchGitError(() =>
      git.createRepo({ provider: 'github', token: GH_TOKEN, name: 'lanstock-data' })
    );
    expect(error).toBeInstanceOf(GitServiceError);
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toContain('同名仓库已存在，可直接绑定已有仓库');
    expect(error.message).toContain('name already exists on this account');
    expect(error.message).not.toContain('docs.github.com');
  });

  it('createRepo：422 但不是同名冲突 -> 400 VALIDATION，附带上游中文提示与原始信息', async () => {
    const { git } = gitWith(() =>
      jsonResponse(
        {
          message: 'Repository creation failed.',
          errors: [
            {
              resource: 'Repository',
              code: 'custom',
              field: 'name',
              message: 'name is too long (maximum is 100 characters)'
            }
          ]
        },
        422
      )
    );
    const error = await catchGitError(() =>
      git.createRepo({ provider: 'github', token: GH_TOKEN, name: 'x'.repeat(101) })
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain('GitHub');
    expect(error.message).toContain('name is too long');
    expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
  });

  it('getRepo：GET /repos/{owner}/{repo}，owner/repo 逐段 encodeURIComponent', async () => {
    const { git, calls } = gitWith(() => jsonResponse(githubRepoJson));
    const result = await git.getRepo({ provider: 'github', token: GH_TOKEN, owner: 'octo-org', repo: 'lanstock-data' });

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe('https://api.github.com/repos/octo-org/lanstock-data');
    expect(calls[0].headers['authorization']).toBe(`Bearer ${GH_TOKEN}`);
    expect(calls[0].headers['x-github-api-version']).toBe('2022-11-28');
    expect(calls[0].body).toBeUndefined();
    expect(result.repo).toEqual(ghRepo);

    // 空格、# 等特殊字符必须编码；repoId 对 GitHub 无意义，仍按 owner/repo 访问
    const encoded = gitWith(() => jsonResponse(githubRepoJson));
    await encoded.git.getRepo({ provider: 'github', token: GH_TOKEN, owner: 'oct o', repo: 'lan stock#1', repoId: '999' });
    expect(encoded.calls[0].url).toBe('https://api.github.com/repos/oct%20o/lan%20stock%231');
  });

  it('getRepo：default_branch / description 缺失时回退 main 与空字符串', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ ...githubRepoJson, default_branch: undefined, description: null, private: false })
    );
    const result = await git.getRepo({ provider: 'github', token: GH_TOKEN, owner: 'octo-org', repo: 'lanstock-data' });
    expect(result.repo).toMatchObject({ branch: 'main', description: '', private: false, fullName: 'octo-org/lanstock-data' });
  });

  it('getFile：GET contents/{path}?ref={branch}，路径逐段编码，base64（含换行）解码为 UTF-8 文本', async () => {
    const filePath = 'lanstock/同步 数据.json';
    const { git, calls } = gitWith(() =>
      jsonResponse({ type: 'file', encoding: 'base64', content: wrapBase64(SAMPLE_B64), sha: 'abc123sha', name: '数据.json' })
    );

    const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: filePath });

    expect(result).toEqual({
      file: { exists: true, content: SAMPLE_TEXT, version: 'abc123sha', revision: 'abc123sha' }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe(
      `https://api.github.com/repos/octo-org/lanstock-data/contents/lanstock/${encodeURIComponent('同步 数据.json')}?ref=main`
    );
    expect(calls[0].url).toContain('%E5%90%8C%E6%AD%A5%20%E6%95%B0%E6%8D%AE.json');
    expect(calls[0].body).toBeUndefined();
    expect(calls[0].headers['authorization']).toBe(`Bearer ${GH_TOKEN}`);
    expect(calls[0].headers['accept']).toBe('application/vnd.github+json');
  });

  it('getFile：嵌套目录逐段编码、ref 使用仓库分支并做 URL 编码', async () => {
    const featureRepo: GitRepoInfo = { ...ghRepo, branch: 'feature/sync data' };
    // 分支含空格会在服务层被拒绝，这里用含斜杠的合法分支验证编码
    const slashRepo: GitRepoInfo = { ...ghRepo, branch: 'feature/sync-v2' };
    const { git, calls } = gitWith(() => jsonResponse({ content: SAMPLE_B64, sha: 's1' }));
    await git.getFile({ provider: 'github', token: GH_TOKEN, repo: slashRepo, path: '/deep/nested dir/a+b.json' });
    expect(calls[0].url).toBe(
      'https://api.github.com/repos/octo-org/lanstock-data/contents/deep/nested%20dir/a%2Bb.json?ref=feature%2Fsync-v2'
    );
    // 非法分支（含空格）在发请求前被拒绝
    const bad = gitWith(() => jsonResponse({}));
    const error = await catchGitError(() => bad.git.getFile({ provider: 'github', token: GH_TOKEN, repo: featureRepo, path: 'a.json' }));
    expect(error.status).toBe(400);
    expect(error.code).toBe('BAD_REQUEST');
    expect(bad.calls).toHaveLength(0);
  });

  it('getFile：404 表示文件不存在，返回 exists:false 而不抛错', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ message: 'Not Found', documentation_url: 'https://docs.github.com' }, 404));
    const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });
    expect(result).toEqual({ file: { exists: false, content: null, version: null, revision: null } });
    expect(calls).toHaveLength(1);
  });

  it('getFile：空文件（content 为空字符串）仍视为存在', async () => {
    const { git } = gitWith(() => jsonResponse({ content: '', sha: 'empty-sha', encoding: 'base64' }));
    const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'empty.json' });
    expect(result.file).toEqual({ exists: true, content: '', version: 'empty-sha', revision: 'empty-sha' });
  });

  it.each([
    ['encoding:none 且 content 为空', { type: 'file', name: 'sync.json', path: 'lanstock/sync.json', sha: 'large-file-sha', size: 1_500_000, encoding: 'none', content: '' }],
    ['响应缺少 content 字段', { type: 'file', name: 'sync.json', path: 'lanstock/sync.json', sha: 'large-file-sha', size: 1_500_000 }]
  ])('getFile：大文件（模拟 >1MB，%s）回退 raw 并保留 sha，读取得到原始同步 JSON', async (_label, envelope) => {
    const largeText = JSON.stringify(
      { schemaVersion: 1, generatedAt: '2026-12-28T00:00:00.000Z', items: [{ id: 'sku-1', name: '10kΩ 电阻' }], blob: 'x'.repeat(4096) },
      null,
      2
    );
    const { git, calls } = gitWith((call) => {
      if (call.headers['accept'] === 'application/vnd.github.raw+json') {
        return textResponse(largeText, 200, 'application/vnd.github.raw+json; charset=utf-8');
      }
      return jsonResponse(envelope);
    });

    const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });

    expect(result).toEqual({
      file: { exists: true, content: largeText, version: 'large-file-sha', revision: 'large-file-sha' }
    });
    expect(JSON.parse(result.file.content ?? '')).toEqual(JSON.parse(largeText));
    // 非 40 位 git blob sha（模拟端）无法用正文哈希校验：raw 之后需再取一次元数据确认版本未变。
    expect(calls).toHaveLength(3);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].headers['accept']).toBe('application/vnd.github+json');
    expect(calls[1].method).toBe('GET');
    expect(calls[1].url).toBe(calls[0].url);
    expect(calls[1].headers['accept']).toBe('application/vnd.github.raw+json');
    expect(calls[1].headers['authorization']).toBe(`Bearer ${GH_TOKEN}`);
    expect(calls[1].headers['x-github-api-version']).toBe('2022-11-28');
    expect(calls[1].body).toBeUndefined();
    expect(calls[2].method).toBe('GET');
    expect(calls[2].url).toBe(calls[0].url);
    expect(calls[2].headers['accept']).toBe('application/vnd.github.object+json');
  });

  it.each([
    ['403', 403],
    ['415', 415]
  ])('getFile：大文件 JSON 响应 %s 时回退 raw，并用 object 媒体类型补取 sha', async (_label, status) => {
    const largeText = '{"schemaVersion":1,"generatedAt":"2026-12-28T00:00:00.000Z","note":"中文 ✓"}';
    const { git, calls } = gitWith((call) => {
      const accept = call.headers['accept'];
      if (accept === 'application/vnd.github.raw+json') {
        return textResponse(largeText, 200, 'application/vnd.github.raw+json; charset=utf-8');
      }
      if (accept === 'application/vnd.github.object+json') {
        return jsonResponse({
          type: 'file',
          name: 'sync.json',
          path: 'lanstock/sync.json',
          sha: 'object-sha',
          size: 1_500_000,
          encoding: 'none',
          content: ''
        });
      }
      return jsonResponse({ message: 'This API returns blobs up to 1 MB in size. Use a different media type.' }, status);
    });

    const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });

    expect(result).toEqual({
      file: { exists: true, content: largeText, version: 'object-sha', revision: 'object-sha' }
    });
    // 首次 JSON 被拒且版本未知：先取读取前版本（object），再读 raw，最后取读取后版本确认前后一致。
    expect(calls.map((call) => call.headers['accept'])).toEqual([
      'application/vnd.github+json',
      'application/vnd.github.object+json',
      'application/vnd.github.raw+json',
      'application/vnd.github.object+json'
    ]);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
    expect(calls.every((call) => call.url === calls[0].url)).toBe(true);
    expect(calls.every((call) => call.headers['authorization'] === `Bearer ${GH_TOKEN}`)).toBe(true);
  });

  it('getFile：无法取得版本元数据时拒绝读取正文（502 UPSTREAM），不返回没有版本的正文', async () => {
    const largeText = '{"schemaVersion":1}';
    const { git, calls } = gitWith((call) => {
      const accept = call.headers['accept'];
      if (accept === 'application/vnd.github.raw+json') {
        return textResponse(largeText, 200, 'application/vnd.github.raw+json; charset=utf-8');
      }
      if (accept === 'application/vnd.github.object+json') {
        return jsonResponse({ message: 'Unsupported media type' }, 415);
      }
      return jsonResponse({ message: 'File is too large for JSON response' }, 403);
    });

    const error = await catchGitError(() =>
      git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' })
    );

    expect(error).toBeInstanceOf(GitServiceError);
    expect(error.status).toBe(502);
    expect(error.code).toBe('UPSTREAM');
    // 拿不到版本就不读取正文：避免返回没有版本、后续 putFile 会无条件覆盖远端的正文。
    expect(calls.map((call) => call.headers['accept'])).toEqual([
      'application/vnd.github+json',
      'application/vnd.github.object+json'
    ]);
  });

  it.each([
    [403, 403, 'FORBIDDEN'],
    [429, 429, 'RATE_LIMIT'],
    [500, 502, 'UPSTREAM']
  ] as const)(
    'getFile：JSON 403 后 raw 回退失败（上游 %s）映射为 %s %s，且不泄露令牌',
    async (upstream, status, code) => {
      const detail = `raw rejected token=${GH_TOKEN}&x=1 (Bearer ${GH_TOKEN})`;
      const { git, calls } = gitWith((call) => {
        const accept = call.headers['accept'];
        if (accept === 'application/vnd.github.raw+json') return jsonResponse({ message: detail }, upstream);
        if (accept === 'application/vnd.github.object+json') {
          return jsonResponse({
            type: 'file',
            name: 'sync.json',
            path: 'lanstock/sync.json',
            sha: 'large-file-sha',
            size: 1_500_000,
            encoding: 'none',
            content: ''
          });
        }
        return jsonResponse({ message: 'File is too large for JSON response' }, 403);
      });

      const error = await catchGitError(() =>
        git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' })
      );

      expect(error).toBeInstanceOf(GitServiceError);
      expect(error.status).toBe(status);
      expect(error.code).toBe(code);
      expect(error.message).toContain('GitHub');
      expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
      expect(error.message).not.toContain(GH_TOKEN);
      expect(String(error)).not.toContain(GH_TOKEN);
      expect(JSON.stringify(error)).not.toContain(GH_TOKEN);
      expect(calls.map((call) => call.headers['accept'])).toEqual([
        'application/vnd.github+json',
        'application/vnd.github.object+json',
        'application/vnd.github.raw+json'
      ]);
    }
  );

  it('getFile：JSON 401 等非大小相关错误不触发 raw 回退，只请求一次并正常脱敏', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ message: `Bad credentials token=${GH_TOKEN}` }, 401));

    const error = await catchGitError(() =>
      git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' })
    );

    expect(error.status).toBe(401);
    expect(error.code).toBe('AUTH');
    expect(error.message).not.toContain(GH_TOKEN);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers['accept']).toBe('application/vnd.github+json');
  });

  it('getFile：raw 请求若仍返回 JSON 信封，则解码其中的 Base64 正文，不把信封或 Base64 文本当文件内容', async () => {
    const { git, calls } = gitWith((call) => {
      if (call.headers['accept'] === 'application/vnd.github.raw+json') {
        return jsonResponse({
          type: 'file',
          name: 'sync.json',
          path: 'lanstock/sync.json',
          sha: 'envelope-sha',
          size: SAMPLE_TEXT.length,
          encoding: 'base64',
          content: wrapBase64(SAMPLE_B64)
        });
      }
      return jsonResponse({
        type: 'file',
        name: 'sync.json',
        path: 'lanstock/sync.json',
        sha: 'large-file-sha',
        size: 1_500_000,
        encoding: 'none',
        content: ''
      });
    });

    const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });

    expect(result.file).toEqual({
      exists: true,
      content: SAMPLE_TEXT,
      version: 'envelope-sha',
      revision: 'envelope-sha'
    });
    expect(result.file.content).not.toBe(SAMPLE_B64);
    expect(result.file.content).not.toContain('"content"');
    expect(calls).toHaveLength(2);
  });

  it('getFile：raw 请求仍返回无正文的 JSON 信封时报 502 数据格式异常，不把信封 JSON 当文件正文', async () => {
    const envelope = {
      type: 'file',
      name: 'sync.json',
      path: 'lanstock/sync.json',
      sha: 'large-file-sha',
      size: 1_500_000,
      encoding: 'none',
      content: ''
    };
    const { git, calls } = gitWith((call) =>
      jsonResponse(call.headers['accept'] === 'application/vnd.github.raw+json' ? { ...envelope, sha: 'raw-sha' } : envelope)
    );

    const error = await catchGitError(() =>
      git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' })
    );

    expect(error).toBeInstanceOf(GitServiceError);
    expect(error.status).toBe(502);
    expect(error.code).toBe('UPSTREAM');
    expect(error.message).toContain('返回的数据格式异常');
    expect(calls).toHaveLength(2);
  });

  it('getFile 大文件 raw 回退保留的 sha 可直接用于 putFile 更新', async () => {
    const largeText = '{"schemaVersion":1,"items":[{"id":"sku-1"}]}';
    const { git, calls } = gitWith((call) => {
      if (call.method === 'PUT') {
        return jsonResponse({ content: { sha: 'next-sha' }, commit: { sha: 'commit-sha' } });
      }
      if (call.headers['accept'] === 'application/vnd.github.raw+json') {
        return textResponse(largeText, 200, 'application/vnd.github.raw+json; charset=utf-8');
      }
      return jsonResponse({
        type: 'file',
        name: 'sync.json',
        path: 'lanstock/sync.json',
        sha: 'large-file-sha',
        size: 1_500_000,
        encoding: 'none',
        content: ''
      });
    });

    const read = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });
    expect(JSON.parse(read.file.content ?? '')).toEqual(JSON.parse(largeText));
    expect(read.file.version).toBe('large-file-sha');

    const put = await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync: update large file',
      contentBase64: UPLOAD_B64,
      version: read.file.version,
      revision: read.file.revision
    });

    expect(put).toEqual({ version: 'next-sha', revision: 'next-sha', commit: 'commit-sha' });
    // 读取阶段：JSON 信封 → raw → 读取后元数据确认版本未变；随后才是 PUT。
    expect(calls).toHaveLength(4);
    expect(calls[2].headers['accept']).toBe('application/vnd.github.object+json');
    expect(calls[3].method).toBe('PUT');
    expect(parseJsonBody(calls[3])).toMatchObject({
      message: 'sync: update large file',
      content: UPLOAD_B64,
      branch: 'main',
      sha: 'large-file-sha'
    });
  });

  describe('N12：GitHub 正文与版本一致性（受控模拟端，不访问真实网络）', () => {
    const contentA = '{"schemaVersion":1,"items":[{"id":"a","name":"10kΩ 电阻"}]}';
    const contentB = '{"schemaVersion":1,"items":[{"id":"a","name":"10kΩ 电阻"},{"id":"b","name":"新增物料"}]}';
    const shaA = gitBlobSha(contentA);
    const shaB = gitBlobSha(contentB);
    const JSON_ACCEPT = 'application/vnd.github+json';
    const RAW_ACCEPT = 'application/vnd.github.raw+json';
    const OBJECT_ACCEPT = 'application/vnd.github.object+json';

    function objectEnvelope(sha: string) {
      return {
        type: 'file',
        name: 'sync.json',
        path: 'lanstock/sync.json',
        sha,
        size: 1_500_000,
        encoding: 'none',
        content: ''
      };
    }

    it('首次 415、元数据读取后远端插入 B：A 正文不会被配上 B 版本，重读后返回 B 正文与 B 版本', async () => {
      let remote = contentA;
      let objectCalls = 0;
      const { git, calls } = gitWith((call) => {
        const accept = call.headers['accept'];
        if (accept === RAW_ACCEPT) {
          return textResponse(remote, 200, 'application/vnd.github.raw+json; charset=utf-8');
        }
        if (accept === OBJECT_ACCEPT) {
          objectCalls += 1;
          const sha = gitBlobSha(remote);
          // 元数据响应发出后、raw 请求前，另一设备把远端从 A 更新为 B。
          if (objectCalls === 1) remote = contentB;
          return jsonResponse(objectEnvelope(sha));
        }
        return jsonResponse({ message: 'Unsupported media type' }, 415);
      });

      const result = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });

      // 第一次读取拿到的 raw 正文是 B，而读取前版本是 A：校验不一致后丢弃并重读，最终返回 B 与 B 的版本。
      expect(result.file).toEqual({ exists: true, content: contentB, version: shaB, revision: shaB });
      expect(result.file.content).not.toBe(contentA);
      expect(calls.map((call) => call.headers['accept'])).toEqual([
        JSON_ACCEPT,
        OBJECT_ACCEPT,
        RAW_ACCEPT,
        JSON_ACCEPT,
        OBJECT_ACCEPT,
        RAW_ACCEPT
      ]);
    });

    it('首次 415、raw 正文返回后远端插入 B：旧正文只带旧版本，putFile 被远端以冲突拒绝，B 不被覆盖', async () => {
      let remote = contentA;
      let rawCalls = 0;
      const { git, calls } = gitWith((call) => {
        const accept = call.headers['accept'];
        if (call.method === 'PUT') {
          const body = parseJsonBody(call);
          if (body.sha !== gitBlobSha(remote)) {
            return jsonResponse(
              { message: `sync.json is at ${gitBlobSha(remote)} but expected ${String(body.sha)}` },
              409
            );
          }
          remote = Buffer.from(String(body.content), 'base64').toString('utf8');
          return jsonResponse({ content: { sha: gitBlobSha(remote) }, commit: { sha: 'commit-after-put' } });
        }
        if (accept === RAW_ACCEPT) {
          rawCalls += 1;
          const body = remote;
          // raw 响应发出后、元数据请求前，另一设备把远端从 A 更新为 B（审阅 N12 的原始时序）。
          if (rawCalls === 1) remote = contentB;
          return textResponse(body, 200, 'application/vnd.github.raw+json; charset=utf-8');
        }
        if (accept === OBJECT_ACCEPT) {
          return jsonResponse(objectEnvelope(gitBlobSha(remote)));
        }
        return jsonResponse({ message: 'Unsupported media type' }, 415);
      });

      const read = await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' });

      // 读到的 A 正文与读取前版本 A 一致，可以安全返回；绝不能把远端已经变成的 B 版本配给 A 正文。
      expect(read.file).toEqual({ exists: true, content: contentA, version: shaA, revision: shaA });
      expect(read.file.version).not.toBe(shaB);

      const error = await catchGitError(() =>
        git.putFile({
          provider: 'github',
          token: GH_TOKEN,
          repo: ghRepo,
          path: 'lanstock/sync.json',
          message: 'sync: stale write attempt',
          contentBase64: base64(contentA),
          version: read.file.version,
          revision: read.file.revision
        })
      );
      expect(error.status).toBe(409);
      expect(error.code).toBe('CONFLICT');
      expect(remote).toBe(contentB);
      expect(calls.some((call) => call.method === 'PUT')).toBe(true);
    });

    it('远端版本已是 B 但 raw 持续返回旧正文 A：重试后返回 409 CONFLICT，不返回未校验的正文', async () => {
      const { git, calls } = gitWith((call) => {
        const accept = call.headers['accept'];
        if (accept === RAW_ACCEPT) {
          return textResponse(contentA, 200, 'application/vnd.github.raw+json; charset=utf-8');
        }
        if (accept === OBJECT_ACCEPT) {
          return jsonResponse(objectEnvelope(shaB));
        }
        return jsonResponse({ message: 'Unsupported media type' }, 415);
      });

      const error = await catchGitError(() =>
        git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' })
      );

      expect(error).toBeInstanceOf(GitServiceError);
      expect(error.status).toBe(409);
      expect(error.code).toBe('CONFLICT');
      expect(error.message).toContain('读取期间发生变化');
      expect(calls.map((call) => call.headers['accept'])).toEqual([
        JSON_ACCEPT,
        OBJECT_ACCEPT,
        RAW_ACCEPT,
        JSON_ACCEPT,
        OBJECT_ACCEPT,
        RAW_ACCEPT,
        JSON_ACCEPT,
        OBJECT_ACCEPT,
        RAW_ACCEPT
      ]);
    });
  });

  it('putFile（新建）：PUT contents/{path}，JSON 体不含 sha；返回 content.sha 作为 version/revision', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({ content: { sha: 'newblobsha', path: 'lanstock/sync.json' }, commit: { sha: 'commit-sha-1' } }, 201)
    );

    const result = await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync: first upload',
      contentBase64: UPLOAD_B64
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('PUT');
    expect(call.url).toBe('https://api.github.com/repos/octo-org/lanstock-data/contents/lanstock/sync.json');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['authorization']).toBe(`Bearer ${GH_TOKEN}`);
    expect(call.headers['accept']).toBe('application/vnd.github+json');
    expect(call.headers['x-github-api-version']).toBe('2022-11-28');
    const body = parseJsonBody(call);
    expect(body).toEqual({ message: 'sync: first upload', content: UPLOAD_B64, branch: 'main' });
    expect('sha' in body).toBe(false);
    expect(result).toEqual({ version: 'newblobsha', revision: 'newblobsha', commit: 'commit-sha-1' });
  });

  it('putFile：支持自定义提交身份 identity，同时写入 author 与 committer', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({ content: { sha: 'newblobsha' }, commit: { sha: 'commit-sha-id' } }, 201)
    );
    const identity = { name: '研发笔记本 · 上海', email: 'lanstock+device-01@lanstock.local' };
    await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync: from device',
      contentBase64: UPLOAD_B64,
      identity
    });
    expect(parseJsonBody(calls[0])).toEqual({
      message: 'sync: from device',
      content: UPLOAD_B64,
      branch: 'main',
      author: identity,
      committer: identity
    });
  });

  it('putFile（更新）：version 存在时 JSON 体带 sha，且不会带空的 version/revision 字段', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ content: { sha: 'updated-sha' }, commit: { sha: 'commit-2' } }));
    const result = await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: UPLOAD_B64,
      version: 'old-sha',
      revision: null
    });

    expect(calls[0].method).toBe('PUT');
    expect(parseJsonBody(calls[0])).toEqual({
      message: 'sync: update',
      content: UPLOAD_B64,
      branch: 'main',
      sha: 'old-sha'
    });
    expect(result).toEqual({ version: 'updated-sha', revision: 'updated-sha', commit: 'commit-2' });
  });

  it('putFile：响应缺少 content / commit 时返回 null 值', async () => {
    const { git } = gitWith(() => jsonResponse({}));
    const result = await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync',
      contentBase64: UPLOAD_B64
    });
    expect(result).toEqual({ version: null, revision: null, commit: null });
  });

  it.each([
    ['409', 409, { message: 'lanstock/sync.json does not match 4b825dc642cb6eb9a060e54bf8d69288fbee4904' }],
    ['422 + "sha" wasn\'t supplied', 422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }],
    ['422 + sha does not match', 422, { message: 'lanstock/sync.json does not match abc123' }],
    ['422 + already exists', 422, { message: 'Invalid request. A file with this name already exists.' }]
  ])('putFile 冲突：%s -> 409 CONFLICT（不泄露堆栈）', async (_label, status, body) => {
    const { git } = gitWith(() => jsonResponse(body, status));
    const error = await catchGitError(() =>
      git.putFile({
        provider: 'github',
        token: GH_TOKEN,
        repo: ghRepo,
        path: 'lanstock/sync.json',
        message: 'sync',
        contentBase64: UPLOAD_B64,
        version: 'old-sha'
      })
    );
    expect(error).toBeInstanceOf(GitServiceError);
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toContain('远程文件已发生变化或同名文件已存在');
  });

  it('putFile：422 但与 sha / 同名文件无关 -> 400 VALIDATION，不会误判为冲突', async () => {
    const { git } = gitWith(() =>
      jsonResponse(
        {
          message: 'Validation Failed',
          errors: [{ resource: 'Content', field: 'message', code: 'invalid' }]
        },
        422
      )
    );
    const error = await catchGitError(() =>
      git.putFile({
        provider: 'github',
        token: GH_TOKEN,
        repo: ghRepo,
        path: 'lanstock/sync.json',
        message: 'sync',
        contentBase64: UPLOAD_B64
      })
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain('Validation Failed');
    expect(error.message).not.toContain('远程文件已发生变化');
  });
});

/* ========================================================================== */
/* Gitee                                                                      */
/* ========================================================================== */

describe('Gitee provider', () => {
  it('verify：GET /user?access_token=...，带头部并映射账号（name 回退 login）', async () => {
    const token = 'gitee_tok+en/='; // 含需 URL 编码的字符
    const { git, calls } = gitWith(() =>
      jsonResponse({
        login: 'gitee-user',
        name: '',
        avatar_url: 'https://avatars.example.com/g/1',
        html_url: 'https://gitee.com/gitee-user'
      })
    );

    const result = await git.verify({ provider: 'gitee', token });

    expect(result).toEqual({
      account: {
        provider: 'gitee',
        login: 'gitee-user',
        name: 'gitee-user',
        avatarUrl: 'https://avatars.example.com/g/1',
        htmlUrl: 'https://gitee.com/gitee-user'
      }
    });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('GET');
    expect(call.url).toBe(`https://gitee.com/api/v5/user?access_token=${encodeURIComponent(token)}`);
    expect(call.url).toContain('access_token=gitee_tok%2Ben%2F%3D');
    expect(new URL(call.url).searchParams.get('access_token')).toBe(token);
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    expect(call.headers['accept']).toBe('application/json');
    expect(call.headers['authorization']).toBeUndefined();
    expect(call.body).toBeUndefined();
  });

  it('verify：保留 name', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ login: 'gitee-user', name: '码云用户', avatar_url: 'a', html_url: 'h' })
    );
    const result = await git.verify({ provider: 'gitee', token: GITEE_TOKEN });
    expect(result.account).toMatchObject({ provider: 'gitee', login: 'gitee-user', name: '码云用户' });
  });

  it('createRepo：POST /user/repos（x-www-form-urlencoded：access_token,name,description,private,auto_init），URL 不带令牌', async () => {
    const { git, calls } = gitWith(() => jsonResponse(giteeRepoJson, 201));

    const result = await git.createRepo({
      provider: 'gitee',
      token: GITEE_TOKEN,
      name: 'lanstock-data',
      description: '同步仓库'
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://gitee.com/api/v5/user/repos');
    expect(call.url).not.toContain(GITEE_TOKEN);
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    expect(call.headers['accept']).toBe('application/json');
    expect(call.headers['authorization']).toBeUndefined();
    const form = formBody(call);
    expect([...form.keys()].sort()).toEqual(['access_token', 'auto_init', 'description', 'name', 'private']);
    expect(form.get('access_token')).toBe(GITEE_TOKEN);
    expect(form.get('name')).toBe('lanstock-data');
    expect(form.get('description')).toBe('同步仓库');
    expect(form.get('private')).toBe('true');
    expect(form.get('auto_init')).toBe('true');

    expect(result.repo).toEqual({
      provider: 'gitee',
      id: '98765',
      owner: 'gitee-user',
      name: 'lanstock-data',
      fullName: 'gitee-user/lanstock-data',
      branch: 'master',
      url: 'https://gitee.com/gitee-user/lanstock-data',
      private: true,
      description: '同步仓库'
    });
  });

  it.each([
    ['422 同名（message）', 422, { message: '仓库名称已存在' }],
    ['400 同名（已经存在）', 400, { message: '仓库已经存在，请更换名称' }],
    ['400 同名（error.message）', 400, { error: { message: 'Repository already exists' } }],
    ['400 同名（already been taken）', 400, { message: 'name has already been taken' }]
  ])('createRepo 冲突：%s -> 409 CONFLICT', async (_label, status, body) => {
    const { git } = gitWith(() => jsonResponse(body, status));
    const error = await catchGitError(() =>
      git.createRepo({ provider: 'gitee', token: GITEE_TOKEN, name: 'lanstock-data' })
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toContain('同名仓库已存在，可直接绑定已有仓库');
  });

  it('createRepo：400 但非同名冲突 -> 400 VALIDATION', async () => {
    const { git } = gitWith(() => jsonResponse({ message: 'name 不能为空' }, 400));
    const error = await catchGitError(() =>
      git.createRepo({ provider: 'gitee', token: GITEE_TOKEN, name: 'lanstock-data' })
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain('name 不能为空');
  });

  it('getRepo：GET /repos/{owner}/{repo}?access_token=...，并映射 owner.namespace 回退与 master 默认分支', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({
        id: 555,
        owner: undefined,
        namespace: { path: 'ns-owner' },
        name: 'lanstock-data',
        full_name: 'ns-owner/lanstock-data',
        default_branch: undefined,
        html_url: 'https://gitee.com/ns-owner/lanstock-data',
        private: false,
        description: null
      })
    );

    const result = await git.getRepo({ provider: 'gitee', token: GITEE_TOKEN, owner: 'ns-owner', repo: 'lanstock-data' });

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe(`https://gitee.com/api/v5/repos/ns-owner/lanstock-data?access_token=${GITEE_TOKEN}`);
    expect(calls[0].headers['user-agent']).toBe('LanStock/0.2.1');
    expect(calls[0].body).toBeUndefined();
    expect(result.repo).toEqual({
      provider: 'gitee',
      id: '555',
      owner: 'ns-owner',
      name: 'lanstock-data',
      fullName: 'ns-owner/lanstock-data',
      branch: 'master',
      url: 'https://gitee.com/ns-owner/lanstock-data',
      private: false,
      description: ''
    });
  });

  it('getRepo：owner/repo 路径段做 encodeURIComponent', async () => {
    const { git, calls } = gitWith(() => jsonResponse(giteeRepoJson));
    await git.getRepo({ provider: 'gitee', token: GITEE_TOKEN, owner: 'gitee user', repo: 'repo#1' });
    expect(calls[0].url).toBe(
      `https://gitee.com/api/v5/repos/gitee%20user/repo%231?access_token=${GITEE_TOKEN}`
    );
  });

  it('getFile：GET /repos/{owner}/{repo}/contents/{path}?access_token=...&ref={branch}，base64 解码并返回 sha', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({ type: 'file', encoding: 'base64', content: wrapBase64(SAMPLE_B64), sha: 'gitee-sha-1', path: 'lanstock/sync.json' })
    );

    const result = await git.getFile({
      provider: 'gitee',
      token: GITEE_TOKEN,
      repo: giteeRepo,
      path: 'lanstock/sync 数据.json'
    });

    expect(result).toEqual({
      file: { exists: true, content: SAMPLE_TEXT, version: 'gitee-sha-1', revision: 'gitee-sha-1' }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe(
      `https://gitee.com/api/v5/repos/gitee-user/lanstock-data/contents/lanstock/sync%20%E6%95%B0%E6%8D%AE.json?access_token=${GITEE_TOKEN}&ref=master`
    );
    expect(calls[0].headers['user-agent']).toBe('LanStock/0.2.1');
    expect(calls[0].body).toBeUndefined();
  });

  it('getFile：404 返回 exists:false', async () => {
    const { git } = gitWith(() => jsonResponse({ message: 'Not Found' }, 404));
    const result = await git.getFile({ provider: 'gitee', token: GITEE_TOKEN, repo: giteeRepo, path: 'missing.json' });
    expect(result).toEqual({ file: { exists: false, content: null, version: null, revision: null } });
  });

  it('putFile（新建）：POST contents/{path}，表单含 access_token/content/message/branch，不带 sha；URL 不带令牌', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({ content: { sha: 'new-gitee-sha' }, commit: { sha: 'gitee-commit-1' } }, 201)
    );

    const result = await git.putFile({
      provider: 'gitee',
      token: GITEE_TOKEN,
      repo: giteeRepo,
      path: 'lanstock/sync.json',
      message: 'sync: first upload',
      contentBase64: UPLOAD_B64
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://gitee.com/api/v5/repos/gitee-user/lanstock-data/contents/lanstock/sync.json');
    expect(call.url).not.toContain(GITEE_TOKEN);
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    const form = formBody(call);
    expect([...form.keys()].sort()).toEqual(['access_token', 'branch', 'content', 'message']);
    expect(form.get('access_token')).toBe(GITEE_TOKEN);
    expect(form.get('content')).toBe(UPLOAD_B64);
    expect(form.get('message')).toBe('sync: first upload');
    expect(form.get('branch')).toBe('master');
    expect(form.has('sha')).toBe(false);
    expect(result).toEqual({ version: 'new-gitee-sha', revision: 'new-gitee-sha', commit: 'gitee-commit-1' });
  });

  it('putFile：支持自定义提交身份 identity，表单带 author/committer 名称与邮箱', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ content: { sha: 'new-gitee-sha' } }, 201));
    await git.putFile({
      provider: 'gitee',
      token: GITEE_TOKEN,
      repo: giteeRepo,
      path: 'lanstock/sync.json',
      message: 'sync: from device',
      contentBase64: UPLOAD_B64,
      identity: { name: '书房台式机', email: 'lanstock+pc-01@lanstock.local' }
    });
    const form = formBody(calls[0]);
    expect(form.get('author[name]')).toBe('书房台式机');
    expect(form.get('author[email]')).toBe('lanstock+pc-01@lanstock.local');
    expect(form.get('committer[name]')).toBe('书房台式机');
    expect(form.get('committer[email]')).toBe('lanstock+pc-01@lanstock.local');
    expect(form.get('message')).toBe('sync: from device');
  });

  it('putFile（更新）：version 存在时用 PUT 且表单带 sha', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ content: { sha: 'updated-gitee-sha' } }));
    const result = await git.putFile({
      provider: 'gitee',
      token: GITEE_TOKEN,
      repo: giteeRepo,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: UPLOAD_B64,
      version: 'old-gitee-sha'
    });

    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toBe('https://gitee.com/api/v5/repos/gitee-user/lanstock-data/contents/lanstock/sync.json');
    const form = formBody(calls[0]);
    expect([...form.keys()].sort()).toEqual(['access_token', 'branch', 'content', 'message', 'sha']);
    expect(form.get('sha')).toBe('old-gitee-sha');
    expect(form.get('access_token')).toBe(GITEE_TOKEN);
    expect(result).toEqual({ version: 'updated-gitee-sha', revision: 'updated-gitee-sha', commit: null });
  });

  it('putFile：响应没有 content.sha 时回退到顶层 sha；两者都没有则 null', async () => {
    const topLevel = gitWith(() => jsonResponse({ sha: 'top-level-sha' }));
    const result = await topLevel.git.putFile({
      provider: 'gitee',
      token: GITEE_TOKEN,
      repo: giteeRepo,
      path: 'lanstock/sync.json',
      message: 'sync',
      contentBase64: UPLOAD_B64
    });
    expect(result).toEqual({ version: 'top-level-sha', revision: 'top-level-sha', commit: null });

    const empty = gitWith(() => jsonResponse({}));
    const emptyResult = await empty.git.putFile({
      provider: 'gitee',
      token: GITEE_TOKEN,
      repo: giteeRepo,
      path: 'lanstock/sync.json',
      message: 'sync',
      contentBase64: UPLOAD_B64
    });
    expect(emptyResult).toEqual({ version: null, revision: null, commit: null });
  });

  it.each([
    ['409 + 冲突', 409, { message: '文件冲突' }],
    ['422 + sha', 422, { message: 'sha 不匹配，请刷新后重试' }],
    ['400 + already exists', 400, { error: { message: 'File already exists' } }],
    ['400 + conflict', 400, { message: 'Update conflict detected' }]
  ])('putFile 冲突：%s -> 409 CONFLICT', async (_label, status, body) => {
    const { git } = gitWith(() => jsonResponse(body, status));
    const error = await catchGitError(() =>
      git.putFile({
        provider: 'gitee',
        token: GITEE_TOKEN,
        repo: giteeRepo,
        path: 'lanstock/sync.json',
        message: 'sync',
        contentBase64: UPLOAD_B64,
        version: 'old-sha'
      })
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toContain('远程文件已发生变化或同名文件已存在');
  });

  it('putFile：400 且与 sha/冲突无关 -> 400 VALIDATION', async () => {
    const { git } = gitWith(() => jsonResponse({ message: 'content 参数缺失' }, 400));
    const error = await catchGitError(() =>
      git.putFile({
        provider: 'gitee',
        token: GITEE_TOKEN,
        repo: giteeRepo,
        path: 'lanstock/sync.json',
        message: 'sync',
        contentBase64: UPLOAD_B64
      })
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain('content 参数缺失');
  });
});

/* ========================================================================== */
/* GitLab                                                                     */
/* ========================================================================== */

describe('GitLab provider', () => {
  it('verify：GET /user，带 PRIVATE-TOKEN 与 UA，不发送 Authorization 头，映射 username/name/avatar/web_url', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({
        username: 'gl-user',
        name: 'GitLab User',
        avatar_url: 'https://gitlab.com/uploads/avatar.png',
        web_url: 'https://gitlab.com/gl-user'
      })
    );

    const result = await git.verify({ provider: 'gitlab', token: GL_TOKEN });

    expect(result).toEqual({
      account: {
        provider: 'gitlab',
        login: 'gl-user',
        name: 'GitLab User',
        avatarUrl: 'https://gitlab.com/uploads/avatar.png',
        htmlUrl: 'https://gitlab.com/gl-user'
      }
    });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('GET');
    expect(call.url).toBe('https://gitlab.com/api/v4/user');
    expect(call.headers['private-token']).toBe(GL_TOKEN);
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    expect(call.headers['accept']).toBe('application/json');
    expect(call.headers['authorization']).toBeUndefined();
    expect(call.body).toBeUndefined();
  });

  it('verify：name 缺失时回退 username', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ username: 'gl-user', name: null, avatar_url: '', web_url: 'https://gitlab.com/gl-user' })
    );
    const result = await git.verify({ provider: 'gitlab', token: GL_TOKEN });
    expect(result.account).toEqual({
      provider: 'gitlab',
      login: 'gl-user',
      name: 'gl-user',
      avatarUrl: '',
      htmlUrl: 'https://gitlab.com/gl-user'
    });
  });

  it('GitLab OAuth 访问令牌使用 Authorization: Bearer，PAT 仍使用 PRIVATE-TOKEN', async () => {
    const oauthToken = 'a'.repeat(64);
    const { git, calls } = gitWith((call) => {
      expect(call.headers.authorization).toBe(`Bearer ${oauthToken}`);
      expect(call.headers['private-token']).toBeUndefined();
      return jsonResponse({ username: 'oauth-user', name: 'OAuth User', avatar_url: '', web_url: 'https://gitlab.com/oauth-user' });
    });
    const result = await git.verify({ provider: 'gitlab', token: oauthToken });
    expect(result.account.login).toBe('oauth-user');
    expect(calls).toHaveLength(1);
    const pat = gitWith(() => jsonResponse({ username: 'pat-user' }));
    await pat.git.verify({ provider: 'gitlab', token: GL_TOKEN });
    expect(pat.calls[0].headers['private-token']).toBe(GL_TOKEN);
    expect(pat.calls[0].headers.authorization).toBeUndefined();
  });

  it('createRepo：POST /projects，JSON 体 {name, path, description, visibility:private, initialize_with_readme:true} 并归一化', async () => {
    const { git, calls } = gitWith(() => jsonResponse(gitlabRepoJson, 201));

    const result = await git.createRepo({
      provider: 'gitlab',
      token: GL_TOKEN,
      name: 'lanstock-data',
      description: '同步仓库'
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://gitlab.com/api/v4/projects');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['private-token']).toBe(GL_TOKEN);
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    expect(parseJsonBody(call)).toEqual({
      name: 'lanstock-data',
      path: 'lanstock-data',
      description: '同步仓库',
      visibility: 'private',
      initialize_with_readme: true
    });

    expect(result.repo).toEqual({
      provider: 'gitlab',
      id: '4242',
      owner: 'group/sub',
      name: 'lanstock-data',
      fullName: 'group/sub/lanstock-data',
      branch: 'main',
      url: 'https://gitlab.com/group/sub/lanstock-data',
      private: true,
      description: '同步仓库'
    });
  });

  it('createRepo：400 且 message 为嵌套对象 {name:[has already been taken]} -> 409 CONFLICT', async () => {
    const { git } = gitWith(() =>
      jsonResponse(
        { message: { name: ['has already been taken'], path: ['has already been taken'] } },
        400
      )
    );
    const error = await catchGitError(() =>
      git.createRepo({ provider: 'gitlab', token: GL_TOKEN, name: 'lanstock-data' })
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toContain('同名仓库已存在，可直接绑定已有仓库');
    expect(error.message).toContain('has already been taken');
  });

  it('createRepo：400 普通校验错误 -> 400 VALIDATION', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ message: "Path can contain only letters, digits, '_', '-' and '.'. Check the path." }, 400)
    );
    const error = await catchGitError(() =>
      git.createRepo({ provider: 'gitlab', token: GL_TOKEN, name: 'LanStock Data' })
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain('GitLab');
    expect(error.message).toContain('Path can contain only letters');
  });

  it('getRepo：无 repoId 时 GET /projects/{encodeURIComponent(owner/repo)}', async () => {
    const { git, calls } = gitWith(() => jsonResponse(gitlabRepoJson));
    const result = await git.getRepo({
      provider: 'gitlab',
      token: GL_TOKEN,
      owner: 'group/sub',
      repo: 'lanstock-data'
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/group%2Fsub%2Flanstock-data');
    expect(new URL(calls[0].url).pathname).toBe('/api/v4/projects/group%2Fsub%2Flanstock-data');
    expect(calls[0].headers['private-token']).toBe(GL_TOKEN);
    expect(calls[0].body).toBeUndefined();
    expect(result.repo).toEqual(gitlabRepo);
  });

  it('getRepo：提供 repoId 时优先 GET /projects/{encodeURIComponent(repoId)}，忽略 owner/repo', async () => {
    const { git, calls } = gitWith(() => jsonResponse(gitlabRepoJson));
    await git.getRepo({ provider: 'gitlab', token: GL_TOKEN, owner: 'group/sub', repo: 'lanstock-data', repoId: '4242' });
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/4242');
    expect(calls[0].url).not.toContain('group');

    const encoded = gitWith(() => jsonResponse(gitlabRepoJson));
    await encoded.git.getRepo({ provider: 'gitlab', token: GL_TOKEN, owner: 'group/sub', repo: 'lanstock-data', repoId: 'group/proj' });
    expect(encoded.calls[0].url).toBe('https://gitlab.com/api/v4/projects/group%2Fproj');
  });

  it('getFile：GET /projects/{id}/repository/files/{encodeURIComponent(path)}?ref={branch}，整条路径编码为 %2F', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({
        file_name: 'sync.json',
        file_path: 'lanstock/sync.json',
        encoding: 'base64',
        content: wrapBase64(SAMPLE_B64),
        blob_id: 'blob-sha-1',
        last_commit_id: 'last-commit-sha-2',
        commit_id: 'commit-sha-3'
      })
    );

    const result = await git.getFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync 数据.json'
    });

    expect(result).toEqual({
      file: { exists: true, content: SAMPLE_TEXT, version: 'blob-sha-1', revision: 'last-commit-sha-2' }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe(
      'https://gitlab.com/api/v4/projects/4242/repository/files/lanstock%2Fsync%20%E6%95%B0%E6%8D%AE.json?ref=main'
    );
    expect(calls[0].url).not.toContain('/files/lanstock/');
    expect(calls[0].headers['private-token']).toBe(GL_TOKEN);
    expect(calls[0].body).toBeUndefined();
  });

  it('getFile：repo.id 为空时以 encodeURIComponent(owner/name) 作为项目标识', async () => {
    const noIdRepo: GitRepoInfo = { ...gitlabRepo, id: '' };
    const { git, calls } = gitWith(() =>
      jsonResponse({ content: SAMPLE_B64, blob_id: 'b', last_commit_id: 'c' })
    );
    await git.getFile({ provider: 'gitlab', token: GL_TOKEN, repo: noIdRepo, path: 'lanstock/同步.json' });
    expect(calls[0].url).toBe(
      `https://gitlab.com/api/v4/projects/${encodeURIComponent('group/sub/lanstock-data')}/repository/files/${encodeURIComponent('lanstock/同步.json')}?ref=main`
    );
  });

  it('getFile：404 返回 exists:false', async () => {
    const { git } = gitWith(() => jsonResponse({ message: '404 File Not Found' }, 404));
    const result = await git.getFile({ provider: 'gitlab', token: GL_TOKEN, repo: gitlabRepo, path: 'lanstock/missing.json' });
    expect(result).toEqual({ file: { exists: false, content: null, version: null, revision: null } });
  });

  it('putFile（新建）：无 version 时 POST /repository/files/{encodedPath}，JSON 体为 {branch, content, commit_message}，不带 last_commit_id', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse(
        {
          file_path: 'lanstock/sync.json',
          branch: 'main',
          blob_id: 'new-blob-id',
          commit_id: 'new-commit-id',
          last_commit_id: 'new-last-commit-id'
        },
        201
      )
    );

    const result = await git.putFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json',
      message: 'sync: first upload',
      contentBase64: UPLOAD_B64,
      version: null,
      revision: null
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://gitlab.com/api/v4/projects/4242/repository/files/lanstock%2Fsync.json');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['private-token']).toBe(GL_TOKEN);
    expect(call.headers['user-agent']).toBe('LanStock/0.2.1');
    const body = parseJsonBody(call);
    expect(body).toEqual({
      branch: 'main',
      content: UPLOAD_B64,
      encoding: 'base64',
      commit_message: 'sync: first upload'
    });
    expect('last_commit_id' in body).toBe(false);
    // 上传内容不做二次解码：原样发送 Base64
    expect(body.content).toBe(UPLOAD_B64);
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toBe(UPLOAD_TEXT);
    expect(result).toEqual({ version: 'new-blob-id', revision: 'new-last-commit-id', commit: 'new-commit-id' });
  });

  it('putFile：支持自定义作者 author_name/author_email（GitLab 文件 API 不设置 committer）', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ blob_id: 'new-blob-id' }, 201));
    await git.putFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json',
      message: 'sync: from device',
      contentBase64: UPLOAD_B64,
      identity: { name: '办公室工作站', email: 'lanstock+ws-01@lanstock.local' }
    });
    const body = parseJsonBody(calls[0]);
    expect(body).toMatchObject({
      branch: 'main',
      content: UPLOAD_B64,
      encoding: 'base64',
      commit_message: 'sync: from device',
      author_name: '办公室工作站',
      author_email: 'lanstock+ws-01@lanstock.local'
    });
    expect('committer_name' in body).toBe(false);
    expect('committer_email' in body).toBe(false);
  });

  it('putFile（更新）：version 存在时用 PUT，revision 作为 last_commit_id 发送（version 本身不发送）', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({ blob_id: 'updated-blob', last_commit_id: 'updated-last-commit', commit_id: 'updated-commit' })
    );
    const result = await git.putFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: UPLOAD_B64,
      version: 'old-blob-id',
      revision: 'old-last-commit-id'
    });

    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/4242/repository/files/lanstock%2Fsync.json');
    expect(parseJsonBody(calls[0])).toEqual({
      branch: 'main',
      content: UPLOAD_B64,
      encoding: 'base64',
      commit_message: 'sync: update',
      last_commit_id: 'old-last-commit-id'
    });
    expect(result).toEqual({
      version: 'updated-blob',
      revision: 'updated-last-commit',
      commit: 'updated-commit'
    });
  });

  it('putFile（更新）：version 存在但 revision 缺失时先补齐 last_commit_id；写入后重新读取元数据，绝不回传旧版本', async () => {
    let getCount = 0;
    const { git, calls } = gitWith((call) => {
      if (call.method === 'GET') {
        getCount += 1;
        return jsonResponse(
          getCount === 1
            ? { blob_id: 'old-blob-id', last_commit_id: 'current-last-commit' }
            : { blob_id: 'new-blob', last_commit_id: 'new-last-commit' }
        );
      }
      return jsonResponse({ file_path: 'lanstock/sync.json', branch: 'main' });
    });
    const result = await git.putFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: UPLOAD_B64,
      version: 'old-blob-id'
    });

    expect(calls).toHaveLength(3);
    expect(calls[0].method).toBe('GET');
    expect(calls[1].method).toBe('PUT');
    const body = parseJsonBody(calls[1]);
    expect(body).toEqual({
      branch: 'main',
      content: UPLOAD_B64,
      encoding: 'base64',
      commit_message: 'sync: update',
      last_commit_id: 'current-last-commit'
    });
    expect(result).toEqual({ version: 'new-blob', revision: 'new-last-commit', commit: 'new-last-commit' });
  });

  it('putFile（更新）：version 缺 revision 且远端 blob_id 已变化时返回 409 CONFLICT，不发送 PUT 覆盖他人提交', async () => {
    const { git, calls } = gitWith(() =>
      jsonResponse({ blob_id: 'newer-blob-id', last_commit_id: 'newer-last-commit' })
    );
    await expect(
      git.putFile({
        provider: 'gitlab',
        token: GL_TOKEN,
        repo: gitlabRepo,
        path: 'lanstock/sync.json',
        message: 'sync: update',
        contentBase64: UPLOAD_B64,
        version: 'old-blob-id'
      })
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
  });

  it('putFile → getFile 往返：创建与更新均声明 encoding:base64，读取解码一次得到原始同步 JSON', async () => {
    type StoredFile = { text: string; blobId: string; commitId: string; lastCommitId: string };
    const store: { current: StoredFile | null } = { current: null };
    let seq = 0;

    const handler = (call: RecordedCall): Response => {
      if (call.method === 'POST' || call.method === 'PUT') {
        const body = parseJsonBody(call);
        // 模拟 GitLab Repository Files API：未声明 encoding 时默认按 text 存储（Base64 文本会被原样存下）。
        const storedText =
          body.encoding === 'base64' ? Buffer.from(body.content, 'base64').toString('utf8') : String(body.content);
        seq += 1;
        store.current = {
          text: storedText,
          blobId: `blob-${seq}`,
          commitId: `commit-${seq}`,
          lastCommitId: `last-commit-${seq}`
        };
        return jsonResponse(
          {
            file_path: 'lanstock/sync.json',
            branch: 'main',
            blob_id: store.current.blobId,
            commit_id: store.current.commitId,
            last_commit_id: store.current.lastCommitId
          },
          call.method === 'POST' ? 201 : 200
        );
      }

      const current = store.current;
      if (!current) return jsonResponse({ message: '404 File Not Found' }, 404);
      // 模拟 GitLab 读取接口：默认返回 Base64 编码的已存储内容。
      return jsonResponse({
        file_name: 'sync.json',
        file_path: 'lanstock/sync.json',
        encoding: 'base64',
        content: wrapBase64(Buffer.from(current.text, 'utf8').toString('base64')),
        blob_id: current.blobId,
        last_commit_id: current.lastCommitId,
        commit_id: current.commitId
      });
    };

    const { git, calls } = gitWith(handler);

    // 首次上传（POST）
    const created = await git.putFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json',
      message: 'sync: first upload',
      contentBase64: UPLOAD_B64
    });
    expect(created).toEqual({ version: 'blob-1', revision: 'last-commit-1', commit: 'commit-1' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/4242/repository/files/lanstock%2Fsync.json');
    expect(parseJsonBody(calls[0]).encoding).toBe('base64');

    const firstRead = await git.getFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json'
    });
    expect(firstRead.file.exists).toBe(true);
    expect(firstRead.file.content).toBe(UPLOAD_TEXT);
    expect(() => JSON.parse(firstRead.file.content ?? '')).not.toThrow();
    expect(JSON.parse(firstRead.file.content ?? '')).toEqual(JSON.parse(UPLOAD_TEXT));
    expect(firstRead.file).toMatchObject({ version: 'blob-1', revision: 'last-commit-1' });

    // 再次上传（PUT，带 last_commit_id）
    const nextText = JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-29T00:00:00.000Z',
      items: [{ id: 'sku-1', quantity: 2 }]
    });
    const updated = await git.putFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json',
      message: 'sync: update',
      contentBase64: base64(nextText),
      version: firstRead.file.version,
      revision: firstRead.file.revision
    });
    expect(updated).toEqual({ version: 'blob-2', revision: 'last-commit-2', commit: 'commit-2' });
    const putCall = calls[2];
    expect(putCall.method).toBe('PUT');
    const putBody = parseJsonBody(putCall);
    expect(putBody.encoding).toBe('base64');
    expect(putBody.last_commit_id).toBe('last-commit-1');

    const secondRead = await git.getFile({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: gitlabRepo,
      path: 'lanstock/sync.json'
    });
    expect(secondRead.file.content).toBe(nextText);
    expect(JSON.parse(secondRead.file.content ?? '')).toEqual(JSON.parse(nextText));
    expect(secondRead.file).toMatchObject({ version: 'blob-2', revision: 'last-commit-2' });
    expect(calls).toHaveLength(4);
  });

  it.each([
    ['400 changed', 400, { message: 'You are attempting to update a file that has changed since you last synchronized it. You must refresh the file before you can make any changes.' }],
    ['409 already exists', 409, { message: 'A file with this name already exists' }],
    ['400 already been taken', 400, { message: 'file path has already been taken' }],
    ['400 conflict', 400, { message: 'File conflict' }]
  ])('putFile 冲突：%s -> 409 CONFLICT', async (_label, status, body) => {
    const { git } = gitWith(() => jsonResponse(body, status));
    const error = await catchGitError(() =>
      git.putFile({
        provider: 'gitlab',
        token: GL_TOKEN,
        repo: gitlabRepo,
        path: 'lanstock/sync.json',
        message: 'sync',
        contentBase64: UPLOAD_B64,
        version: 'old-blob-id',
        revision: 'old-last-commit-id'
      })
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toContain('远程文件已发生变化或同名文件已存在');
  });

  it('putFile：400 普通校验错误 -> 400 VALIDATION', async () => {
    const { git } = gitWith(() => jsonResponse({ message: 'content is invalid base64' }, 400));
    const error = await catchGitError(() =>
      git.putFile({
        provider: 'gitlab',
        token: GL_TOKEN,
        repo: gitlabRepo,
        path: 'lanstock/sync.json',
        message: 'sync',
        contentBase64: UPLOAD_B64
      })
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain('content is invalid base64');
  });
});

/* ========================================================================== */
/* 错误映射统一规则（三平台 × 全部状态）                                         */
/* ========================================================================== */

describe('错误映射统一规则', () => {
  const cases: Array<{ upstream: number; code: GitErrorCode; httpStatus: number }> = [
    { upstream: 401, code: 'AUTH', httpStatus: 401 },
    { upstream: 403, code: 'FORBIDDEN', httpStatus: 403 },
    { upstream: 404, code: 'NOT_FOUND', httpStatus: 404 },
    { upstream: 429, code: 'RATE_LIMIT', httpStatus: 429 },
    { upstream: 409, code: 'CONFLICT', httpStatus: 409 },
    { upstream: 422, code: 'VALIDATION', httpStatus: 400 },
    { upstream: 400, code: 'VALIDATION', httpStatus: 400 },
    { upstream: 500, code: 'UPSTREAM', httpStatus: 502 },
    { upstream: 503, code: 'UPSTREAM', httpStatus: 502 },
    { upstream: 418, code: 'UPSTREAM', httpStatus: 502 }
  ];

  const providers: Array<{ provider: 'github' | 'gitee' | 'gitlab'; token: string; name: string; errorBody: (detail: string) => unknown }> = [
    { provider: 'github', token: GH_TOKEN, name: 'GitHub', errorBody: (detail) => ({ message: detail }) },
    { provider: 'gitee', token: GITEE_TOKEN, name: 'Gitee', errorBody: (detail) => ({ error: { message: detail } }) },
    { provider: 'gitlab', token: GL_TOKEN, name: 'GitLab', errorBody: (detail) => ({ message: detail }) }
  ];

  for (const { provider, token, name, errorBody } of providers) {
    it.each(cases)(`${name} verify：上游 $upstream -> 对外 $httpStatus $code，消息中文并脱敏令牌`, async ({ upstream, code, httpStatus }) => {
      const detail = `upstream rejected request #${upstream} for token=${token}&x=1 (Bearer ${token})`;
      const { git } = gitWith(() => jsonResponse(errorBody(detail), upstream));
      const error = await catchGitError(() => git.verify({ provider, token }));

      expect(error).toBeInstanceOf(GitServiceError);
      expect(error.name).toBe('GitServiceError');
      expect(error.status).toBe(httpStatus);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
      expect(error.message).toContain(name);
      expect(error.message).toContain(`upstream rejected request #${upstream}`);
      // 令牌绝不能出现在对外错误文本或序列化结果中
      expect(error.message).not.toContain(token);
      expect(error.message).not.toContain(encodeURIComponent(token));
      expect(error.message).toContain('token=***');
      expect(String(error)).not.toContain(token);
      expect(JSON.stringify({ message: error.message, code: error.code, status: error.status })).not.toContain(token);
      // 错误对象可被安全序列化为 JSON（status / code 均为自有可枚举属性）
      expect(JSON.parse(JSON.stringify(error))).toMatchObject({ status: httpStatus, code });
    });
  }

  it('Gitee 的 error.message 与 error_description 形式都能提取并脱敏', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ error: 'invalid_token', error_description: `Invalid access token: ${GITEE_TOKEN}` }, 401)
    );
    const error = await catchGitError(() => git.verify({ provider: 'gitee', token: GITEE_TOKEN }));
    expect(error.status).toBe(401);
    expect(error.code).toBe('AUTH');
    expect(error.message).toContain('Invalid access token');
    expect(error.message).not.toContain(GITEE_TOKEN);
    expect(error.message).toContain('***');
  });

  it('GitLab 401 的 message 为 {"error": "invalid_token"} 样式时也能映射 AUTH', async () => {
    const { git } = gitWith(() =>
      jsonResponse({ error: 'invalid_token', error_description: 'The access token is invalid' }, 401)
    );
    const error = await catchGitError(() => git.verify({ provider: 'gitlab', token: GL_TOKEN }));
    expect(error.status).toBe(401);
    expect(error.code).toBe('AUTH');
    expect(error.message).toContain('GitLab 身份验证失败');
    expect(error.message).toContain('The access token is invalid');
  });

  it('非 JSON 的错误响应（HTML 网关页 / 纯文本）被清洗为单行文本且不含 HTML 标签', async () => {
    const html = '<html><head><style>body{color:red}</style></head><body><h1>502 Bad Gateway</h1><p>nginx &amp; upstream</p></body></html>';
    const { git } = gitWith(() => textResponse(html, 502, 'text/html'));
    const error = await catchGitError(() => git.verify({ provider: 'github', token: GH_TOKEN }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('UPSTREAM');
    expect(error.message).toContain('502 Bad Gateway');
    expect(error.message).toContain('nginx & upstream');
    expect(error.message).not.toMatch(/<[a-z/]/i);
    expect(error.message).not.toContain('color:red');

    const text = gitWith(() => textResponse('Service Unavailable', 503));
    const textError = await catchGitError(() => text.git.verify({ provider: 'gitlab', token: GL_TOKEN }));
    expect(textError.status).toBe(502);
    expect(textError.code).toBe('UPSTREAM');
    expect(textError.message).toContain('Service Unavailable');
  });

  it('2xx 但响应不是 JSON 对象（HTML / 数组 / 空体）-> 502 UPSTREAM 数据格式异常', async () => {
    const bodies: Array<[string, Response]> = [
      ['html', textResponse('<html>login page</html>', 200, 'text/html')],
      ['array', jsonResponse([1, 2, 3])],
      ['null json', jsonResponse(null)],
      ['empty', new Response(null, { status: 204 })]
    ];
    for (const [label, response] of bodies) {
      const { git } = gitWith(() => response.clone());
      const error = await catchGitError(() => git.verify({ provider: 'github', token: GH_TOKEN }));
      expect(error.status, label).toBe(502);
      expect(error.code, label).toBe('UPSTREAM');
      expect(error.message, label).toContain('返回的数据格式异常');
    }
  });

  it('网络异常：三平台均映射 502 NETWORK，中文提示，不泄露底层异常信息或令牌', async () => {
    for (const [provider, token, name] of [
      ['github', GH_TOKEN, 'GitHub'],
      ['gitee', GITEE_TOKEN, 'Gitee'],
      ['gitlab', GL_TOKEN, 'GitLab']
    ] as const) {
      const { impl, calls } = makeGitFetch(() => {
        throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND api.${provider}.example token=${token}`);
      });
      const git = createGitService(impl);
      const error = await catchGitError(() => git.verify({ provider, token }));
      expect(error).toBeInstanceOf(GitServiceError);
      expect(error.status).toBe(502);
      expect(error.code).toBe('NETWORK');
      expect(error.message).toContain(`无法连接 ${name}`);
      expect(error.message).not.toContain('ENOTFOUND');
      expect(error.message).not.toContain('TypeError');
      expect(error.message).not.toContain(token);
      expect(calls).toHaveLength(1);
    }
  });

  it('超时：fetch 一直不返回 -> 502 NETWORK 超时提示，并中止 AbortSignal', async () => {
    let aborted = false;
    const started = Date.now();
    const { impl, calls } = makeGitFetch(
      (_call) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = _call.rawInit?.signal;
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        })
    );
    const git = createGitService(impl, { timeoutMs: 30 });
    const error = await catchGitError(() => git.verify({ provider: 'github', token: GH_TOKEN }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('NETWORK');
    expect(error.message).toContain('超时');
    expect(error.message).toContain('GitHub');
    expect(aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('getRepo 404 -> 404 NOT_FOUND；getFile 404 只代表文件不存在，其它状态仍走统一错误映射', async () => {
    const notFound = gitWith(() => jsonResponse({ message: 'Not Found' }, 404));
    const repoError = await catchGitError(() =>
      notFound.git.getRepo({ provider: 'github', token: GH_TOKEN, owner: 'octo-org', repo: 'missing-repo' })
    );
    expect(repoError.status).toBe(404);
    expect(repoError.code).toBe('NOT_FOUND');
    expect(repoError.message).toContain('未找到对应的 GitHub 仓库或文件');

    for (const [status, code, httpStatus] of [
      [401, 'AUTH', 401],
      [403, 'FORBIDDEN', 403],
      [429, 'RATE_LIMIT', 429],
      [500, 'UPSTREAM', 502]
    ] as const) {
      const failing = gitWith(() => jsonResponse({ message: 'boom' }, status));
      const error = await catchGitError(() =>
        failing.git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: 'lanstock/sync.json' })
      );
      expect(error.status).toBe(httpStatus);
      expect(error.code).toBe(code);
    }
  });

  it('createRepo 遇到 403 不会被当作同名仓库冲突：返回 FORBIDDEN', async () => {
    const { git } = gitWith(() => jsonResponse({ message: 'Resource not accessible by personal access token' }, 403));
    const error = await catchGitError(() =>
      git.createRepo({ provider: 'github', token: GH_TOKEN, name: 'lanstock-data' })
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('Resource not accessible');
  });
});

/* ========================================================================== */
/* 纯函数：normalize*Repo                                                      */
/* ========================================================================== */

describe('normalizeGitHubRepo / normalizeGiteeRepo / normalizeGitLabRepo', () => {
  it('normalizeGitHubRepo：完整字段映射与默认值', () => {
    expect(normalizeGitHubRepo(githubRepoJson)).toEqual({
      provider: 'github',
      id: '123456',
      owner: 'octo-org',
      name: 'lanstock-data',
      fullName: 'octo-org/lanstock-data',
      branch: 'main',
      url: 'https://github.com/octo-org/lanstock-data',
      private: true,
      description: 'LanStock 同步仓库'
    });
    expect(normalizeGitHubRepo({})).toEqual({
      provider: 'github',
      id: '',
      owner: '',
      name: '',
      fullName: '',
      branch: 'main',
      url: '',
      private: false,
      description: ''
    });
    expect(normalizeGitHubRepo(null, { owner: 'fallback-owner', name: 'fallback-repo' })).toMatchObject({
      owner: 'fallback-owner',
      name: 'fallback-repo',
      fullName: 'fallback-owner/fallback-repo',
      branch: 'main'
    });
    expect(
      normalizeGitHubRepo({ id: 0, owner: { login: 'a' }, name: 'b', default_branch: 'dev', private: 1, description: undefined })
    ).toMatchObject({ id: '0', owner: 'a', name: 'b', fullName: 'a/b', branch: 'dev', private: true, description: '' });
  });

  it('normalizeGiteeRepo：owner.login 优先、其次 namespace.path；name 取 path 再取 name；默认 master', () => {
    expect(normalizeGiteeRepo(giteeRepoJson)).toEqual({
      provider: 'gitee',
      id: '98765',
      owner: 'gitee-user',
      name: 'lanstock-data',
      fullName: 'gitee-user/lanstock-data',
      branch: 'master',
      url: 'https://gitee.com/gitee-user/lanstock-data',
      private: true,
      description: '同步仓库'
    });

    // owner.login 优先于 namespace.path；path 优先于 name
    expect(
      normalizeGiteeRepo({
        id: '1',
        owner: { login: 'login-owner' },
        namespace: { path: 'ns-owner' },
        path: 'repo-path',
        name: 'Repo Name',
        full_name: 'login-owner/repo-path',
        default_branch: 'develop',
        html_url: 'https://gitee.com/login-owner/repo-path',
        private: false,
        description: 'd'
      })
    ).toMatchObject({ owner: 'login-owner', name: 'repo-path', branch: 'develop', private: false });

    // owner 缺失 -> namespace.path；path 缺失 -> name；full_name 缺失 -> owner/name；默认分支 master
    expect(
      normalizeGiteeRepo({ id: 7, owner: null, namespace: { path: 'ns-owner' }, name: 'only-name', private: undefined })
    ).toEqual({
      provider: 'gitee',
      id: '7',
      owner: 'ns-owner',
      name: 'only-name',
      fullName: 'ns-owner/only-name',
      branch: 'master',
      url: '',
      private: false,
      description: ''
    });

    // 响应完全缺失字段时用入参兜底
    expect(normalizeGiteeRepo({}, { owner: 'input-owner', name: 'input-name' })).toMatchObject({
      owner: 'input-owner',
      name: 'input-name',
      fullName: 'input-owner/input-name',
      branch: 'master'
    });
  });

  it('normalizeGitLabRepo：namespace.full_path 优先；缺失时从 path_with_namespace 去掉结尾 /name', () => {
    expect(normalizeGitLabRepo(gitlabRepoJson)).toEqual({
      provider: 'gitlab',
      id: '4242',
      owner: 'group/sub',
      name: 'lanstock-data',
      fullName: 'group/sub/lanstock-data',
      branch: 'main',
      url: 'https://gitlab.com/group/sub/lanstock-data',
      private: true,
      description: '同步仓库'
    });

    // 没有 namespace -> 从 path_with_namespace 截取，且能处理多级 group
    expect(
      normalizeGitLabRepo({
        id: 9,
        path: 'proj',
        name: 'Proj Name',
        path_with_namespace: 'grp/sub/proj',
        namespace: null,
        default_branch: 'trunk',
        web_url: 'https://gitlab.com/grp/sub/proj',
        visibility: 'internal',
        description: 'x'
      })
    ).toEqual({
      provider: 'gitlab',
      id: '9',
      owner: 'grp/sub',
      name: 'proj',
      fullName: 'grp/sub/proj',
      branch: 'trunk',
      url: 'https://gitlab.com/grp/sub/proj',
      private: false,
      description: 'x'
    });

    // path 缺失 -> name；path_with_namespace 结尾与 name 大小写不同也能截取
    expect(
      normalizeGitLabRepo({ path_with_namespace: 'Grp/MyProj', name: 'myproj', visibility: 'public' })
    ).toMatchObject({ owner: 'Grp', name: 'myproj', fullName: 'Grp/MyProj', private: false, branch: 'main' });

    // 完全缺失时用入参兜底
    expect(normalizeGitLabRepo({}, { owner: 'fallback-group', name: 'fallback-name' })).toEqual({
      provider: 'gitlab',
      id: '',
      owner: 'fallback-group',
      name: 'fallback-name',
      fullName: 'fallback-group/fallback-name',
      branch: 'main',
      url: '',
      private: false,
      description: ''
    });

    // visibility 不是 private 时一律视为公开/内部（非私有）
    expect(normalizeGitLabRepo({ visibility: 'internal' }).private).toBe(false);
    expect(normalizeGitLabRepo({ visibility: undefined, private: true }).private).toBe(false);
    expect(normalizeGitLabRepo({ visibility: 'private' }).private).toBe(true);
  });
});

/* ========================================================================== */
/* 纯函数：错误提取与脱敏                                                      */
/* ========================================================================== */

describe('extractGitErrorMessage', () => {
  it('空响应 / 空白 -> 空字符串', () => {
    expect(extractGitErrorMessage('')).toBe('');
    expect(extractGitErrorMessage('   \n ')).toBe('');
    expect(extractGitErrorMessage(undefined as unknown as string)).toBe('');
  });

  it('GitHub：顶层 message 与 errors[].message 都会被提取', () => {
    const body = JSON.stringify({
      message: 'Repository creation failed.',
      errors: [{ resource: 'Repository', code: 'custom', field: 'name', message: 'name already exists on this account' }],
      documentation_url: 'https://docs.github.com/rest'
    });
    const message = extractGitErrorMessage(body);
    expect(message).toContain('Repository creation failed.');
    expect(message).toContain('name already exists on this account');
    expect(message).not.toContain('docs.github.com');
    expect(message).not.toContain('custom');
  });

  it('GitHub：仅有 errors[].message 时也能提取（422 "sha" wasn\'t supplied）', () => {
    expect(extractGitErrorMessage(JSON.stringify({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }))).toContain(
      '"sha" wasn\'t supplied.'
    );
    expect(
      extractGitErrorMessage(
        JSON.stringify({ message: 'Validation Failed', errors: [{ resource: 'Content', field: 'sha', code: 'missing' }] })
      )
    ).toBe('Validation Failed');
  });

  it('GitLab：message 为嵌套对象 {name: [has already been taken]} 时提取值', () => {
    const message = extractGitErrorMessage(
      JSON.stringify({ message: { name: ['has already been taken'], path: ['has already been taken'] } })
    );
    expect(message).toBe('has already been taken');
  });

  it('GitLab：message 为字符串 / message 数组', () => {
    expect(extractGitErrorMessage(JSON.stringify({ message: '401 Unauthorized' }))).toBe('401 Unauthorized');
    expect(extractGitErrorMessage(JSON.stringify({ message: ['first problem', 'second problem'] }))).toBe(
      'first problem；second problem'
    );
  });

  it('Gitee：error.message、error 字符串、error_description 均可提取，且 error_description 排在 error 之前', () => {
    expect(extractGitErrorMessage(JSON.stringify({ error: { message: 'invalid token', code: 401 } }))).toBe('invalid token');
    const oauth = extractGitErrorMessage(
      JSON.stringify({ error: 'invalid_token', error_description: 'Invalid access token: abc' })
    );
    expect(oauth).toBe('Invalid access token: abc；invalid_token');
  });

  it('纯文本 / HTML 错误页被清洗为单行文本', () => {
    expect(extractGitErrorMessage('Service Unavailable')).toBe('Service Unavailable');
    const html = '<html><head><style>.x{color:red}</style></head><body><h1>502 Bad Gateway</h1>\n<p>nginx &amp; upstream</p></body></html>';
    expect(extractGitErrorMessage(html)).toBe('502 Bad Gateway nginx & upstream');
  });

  it('没有常见 message 字段的 JSON 提取其中的叶子字符串', () => {
    expect(extractGitErrorMessage(JSON.stringify({ ok: false, reason: 'nope' }))).toBe('nope');
    // 非对象 / 无字符串叶子时回退为压缩后的原始文本
    expect(extractGitErrorMessage(JSON.stringify([1, 2, 3]))).toBe('[1,2,3]');
  });
});

describe('redactGitSecrets', () => {
  it('替换当前令牌原文与 URL 编码形式', () => {
    const token = 'gitee+secret/token=';
    const encoded = encodeURIComponent(token);
    const redacted = redactGitSecrets(`raw ${token} encoded ${encoded}`, token);
    expect(redacted).toBe('raw *** encoded ***');
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain(encoded);
  });

  it('清理 access_token= / private_token= 查询参数与键值对', () => {
    expect(redactGitSecrets('GET /x?access_token=abc123&ref=main failed')).toBe(
      'GET /x?access_token=***&ref=main failed'
    );
    expect(redactGitSecrets('private_token=zzz; other=1')).toBe('private_token=***; other=1');
    expect(redactGitSecrets('access_token: form-secret&x=1')).toBe('access_token: ***&x=1');
  });

  it('清理 Bearer 头与常见平台令牌前缀（即使不是当前令牌）', () => {
    const out = redactGitSecrets(
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and ghp_abcdefgh12345678 and glpat-abcdefgh_1234 and github_pat_11ABCDEFG_xyz'
    );
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).not.toContain('ghp_abcdefgh12345678');
    expect(out).not.toContain('glpat-abcdefgh_1234');
    expect(out).not.toContain('github_pat_11ABCDEFG_xyz');
    expect(out).toContain('Bearer ***');
  });

  it('不包含令牌的普通文本保持不变', () => {
    expect(redactGitSecrets('Bad credentials', GH_TOKEN)).toBe('Bad credentials');
    expect(redactGitSecrets('', GH_TOKEN)).toBe('');
  });
});

/* ========================================================================== */
/* 入参校验（服务层最小校验，不发起上游请求）                                     */
/* ========================================================================== */

describe('请求校验：provider / token / 仓库 / 路径 / 内容', () => {
  it('缺少或非法的 provider / token / 请求对象 -> 400 BAD_REQUEST，且不发起请求', async () => {
    const { git, calls } = gitWith(() => jsonResponse({}));
    const invalidRequests: unknown[] = [
      null,
      'string',
      [],
      {},
      { provider: 'github' },
      { provider: 'github', token: '' },
      { provider: 'github', token: '   ' },
      { provider: 'github', token: 'has space token' },
      { provider: 'github', token: 'line\nbreak' },
      { provider: 'github', token: 12345 },
      { provider: 'bitbucket', token: GH_TOKEN },
      { provider: '', token: GH_TOKEN },
      { token: GH_TOKEN }
    ];
    for (const request of invalidRequests) {
      const error = await catchGitError(() => git.verify(request as never));
      expect(error).toBeInstanceOf(GitServiceError);
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
      expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
      // 校验错误信息不能回显令牌
      expect(error.message).not.toContain('has space token');
      expect(error.message).not.toContain('line\nbreak');
    }
    expect(calls).toHaveLength(0);
  });

  it('createRepo：name 缺失 / 空白 / 含斜杠 / 非字符串，description 非字符串 -> 400 BAD_REQUEST', async () => {
    const { git, calls } = gitWith(() => jsonResponse(githubRepoJson, 201));
    const invalid: unknown[] = [
      { provider: 'github', token: GH_TOKEN },
      { provider: 'github', token: GH_TOKEN, name: '' },
      { provider: 'github', token: GH_TOKEN, name: '   ' },
      { provider: 'github', token: GH_TOKEN, name: 'a/b' },
      { provider: 'github', token: GH_TOKEN, name: '..' },
      { provider: 'github', token: GH_TOKEN, name: 123 },
      { provider: 'github', token: GH_TOKEN, name: 'ok', description: 42 },
      { provider: 'gitee', token: GITEE_TOKEN, name: 'ns/repo' }
    ];
    for (const request of invalid) {
      const error = await catchGitError(() => git.createRepo(request as never));
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
    }
    expect(calls).toHaveLength(0);
  });

  it('getRepo：owner / repo 缺失，GitHub owner 含斜杠，repoId 非字符串数字 -> 400；GitLab owner 允许含斜杠', async () => {
    const { git, calls } = gitWith(() => jsonResponse(githubRepoJson));
    const badRequests: unknown[] = [
      { provider: 'github', token: GH_TOKEN, repo: 'r' },
      { provider: 'github', token: GH_TOKEN, owner: 'o' },
      { provider: 'github', token: GH_TOKEN, owner: 'o', repo: '' },
      { provider: 'github', token: GH_TOKEN, owner: 'o/x', repo: 'r' },
      { provider: 'github', token: GH_TOKEN, owner: 'o', repo: 'r/x' },
      { provider: 'github', token: GH_TOKEN, owner: 'o', repo: 'r', repoId: { id: 1 } }
    ];
    for (const request of badRequests) {
      const error = await catchGitError(() => git.getRepo(request as never));
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
    }
    expect(calls).toHaveLength(0);

    const gitlab = gitWith(() => jsonResponse(gitlabRepoJson));
    await expect(
      gitlab.git.getRepo({ provider: 'gitlab', token: GL_TOKEN, owner: 'group/sub', repo: 'lanstock-data' })
    ).resolves.toMatchObject({ repo: { fullName: 'group/sub/lanstock-data' } });
    expect(gitlab.calls).toHaveLength(1);
  });

  it('getFile / putFile：repo 缺失、repo.provider 与请求不一致、repo.owner/name 缺失 -> 400', async () => {
    const { git, calls } = gitWith(() => jsonResponse({}));
    const mismatch = { ...ghRepo, provider: 'gitee' as const };
    const cases: Array<() => Promise<unknown>> = [
      () => git.getFile({ provider: 'github', token: GH_TOKEN, repo: undefined as unknown as GitRepoInfo, path: 'a.json' }),
      () => git.getFile({ provider: 'github', token: GH_TOKEN, repo: { ...ghRepo, provider: 'gitee' as GitRepoInfo['provider'] }, path: 'a.json' }),
      () => git.getFile({ provider: 'gitlab', token: GL_TOKEN, repo: mismatch as unknown as GitRepoInfo, path: 'a.json' }),
      () => git.getFile({ provider: 'github', token: GH_TOKEN, repo: { ...ghRepo, owner: '' }, path: 'a.json' }),
      () => git.getFile({ provider: 'github', token: GH_TOKEN, repo: { ...ghRepo, name: '' }, path: 'a.json' }),
      () => git.getFile({ provider: 'github', token: GH_TOKEN, repo: { ...ghRepo, provider: undefined as unknown as 'github' }, path: 'a.json' }),
      () => git.putFile({ provider: 'gitlab', token: GL_TOKEN, repo: ghRepo as unknown as GitRepoInfo, path: 'a.json', message: 'm', contentBase64: UPLOAD_B64 }),
      () => git.putFile({ provider: 'github', token: GH_TOKEN, repo: { ...ghRepo, owner: 'a/b' }, path: 'a.json', message: 'm', contentBase64: UPLOAD_B64 })
    ];
    for (const fn of cases) {
      const error = await catchGitError(fn);
      expect(error).toBeInstanceOf(GitServiceError);
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
    }
    expect(calls).toHaveLength(0);
  });

  it('路径校验：空、含 .. 或 . 段、空段、尾部斜杠、控制字符 -> 400；前导斜杠与反斜杠会被规范化', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ content: SAMPLE_B64, sha: 's' }));
    const badPaths: unknown[] = [
      undefined,
      null,
      123,
      '',
      '   ',
      '/',
      '..',
      'a/../b.json',
      'lanstock/./sync.json',
      'lanstock//sync.json',
      'lanstock/',
      'lanstock/\u0000.json',
      'a'.repeat(1025)
    ];
    for (const filePath of badPaths) {
      const error = await catchGitError(() => git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: filePath as string }));
      expect(error.status, String(filePath)).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
    }
    expect(calls).toHaveLength(0);

    // 前导斜杠被去掉，反斜杠视为分隔符，前后空白被 trim
    await git.getFile({ provider: 'github', token: GH_TOKEN, repo: ghRepo, path: '  /lanstock\\sub\\sync.json  ' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.github.com/repos/octo-org/lanstock-data/contents/lanstock/sub/sync.json?ref=main');
  });

  it('putFile：message 缺失/空白、contentBase64 缺失/非字符串/非法 Base64、version 类型错误 -> 400', async () => {
    const { git, calls } = gitWith(() => jsonResponse({}));
    const base = {
      provider: 'github' as const,
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync',
      contentBase64: UPLOAD_B64
    };
    const invalid: unknown[] = [
      { ...base, message: undefined },
      { ...base, message: '   ' },
      { ...base, message: 123 },
      { ...base, contentBase64: undefined },
      { ...base, contentBase64: 123 },
      { ...base, contentBase64: 'not base64!' },
      { ...base, contentBase64: 'abc' },
      { ...base, contentBase64: 'ab=c' },
      { ...base, version: { sha: 'x' } },
      { ...base, revision: ['x'] },
      { ...base, identity: 'not-object' },
      { ...base, identity: { name: '', email: 'device@lanstock.local' } },
      { ...base, identity: { name: '设备\n换行', email: 'device@lanstock.local' } },
      { ...base, identity: { name: '设备', email: 'not-an-email' } },
      { ...base, identity: { name: '设备', email: 'a b@lanstock.local' } }
    ];
    for (const request of invalid) {
      const error = await catchGitError(() => git.putFile(request as never));
      expect(error.status).toBe(400);
      expect(error.code).toBe('BAD_REQUEST');
    }
    expect(calls).toHaveLength(0);
  });

  it('空文件内容（contentBase64 为空字符串）是合法的；Base64 中的换行/空白会被清理后上传', async () => {
    const { git, calls } = gitWith(() => jsonResponse({ content: { sha: 's' }, commit: { sha: 'c' } }));
    await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/empty.json',
      message: 'sync: empty file',
      contentBase64: ''
    });
    expect(parseJsonBody(calls[0]).content).toBe('');

    const wrapped = wrapBase64(UPLOAD_B64);
    await git.putFile({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      path: 'lanstock/sync.json',
      message: 'sync: wrapped base64',
      contentBase64: `  ${wrapped}  `
    });
    expect(parseJsonBody(calls[1]).content).toBe(UPLOAD_B64);
  });

  it('仓库分支缺省时按平台默认值（github/gitlab=main、gitee=master）参与请求', async () => {
    const gh = gitWith(() => jsonResponse({ content: SAMPLE_B64, sha: 's' }));
    await gh.git.getFile({ provider: 'github', token: GH_TOKEN, repo: { ...ghRepo, branch: '' }, path: 'a.json' });
    expect(gh.calls[0].url).toContain('?ref=main');

    const ge = gitWith(() => jsonResponse({ content: SAMPLE_B64, sha: 's' }));
    await ge.git.getFile({ provider: 'gitee', token: GITEE_TOKEN, repo: { ...giteeRepo, branch: '' }, path: 'a.json' });
    expect(ge.calls[0].url).toContain('&ref=master');

    const gl = gitWith(() => jsonResponse({ content: SAMPLE_B64, blob_id: 'b', last_commit_id: 'c' }));
    await gl.git.getFile({ provider: 'gitlab', token: GL_TOKEN, repo: { ...gitlabRepo, branch: '' }, path: 'a.json' });
    expect(gl.calls[0].url).toContain('?ref=main');
  });

  it('上游返回 200 但响应体读取失败 -> 502 NETWORK', async () => {
    const broken = {
      status: 200,
      text: () => Promise.reject(new Error('socket closed'))
    } as unknown as Response;
    const { impl } = makeGitFetch(() => broken);
    const git: GitService = createGitService(impl);
    const error = await catchGitError(() => git.verify({ provider: 'github', token: GH_TOKEN }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('NETWORK');
    expect(error.message).toContain('读取 GitHub 的响应失败');
  });
});
