import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import {
  GitServiceError,
  createGitService,
  normalizeGitHubRepo,
  normalizeGitLabRepo,
  type GitFetchLike
} from '../../server/git';
import type { GitRepoInfo } from '../../shared/contracts';

const GH_TOKEN = 'ghp_LanStockBatchToken1234567890';
const GL_TOKEN = 'glpat-LanStockBatchToken12345';
const ghRepo: GitRepoInfo = normalizeGitHubRepo({
  id: 1,
  name: 'lanstock-data',
  owner: { login: 'octo-org' },
  private: true,
  html_url: 'https://github.com/octo-org/lanstock-data',
  default_branch: 'main'
});
const glRepo: GitRepoInfo = normalizeGitLabRepo({
  id: 2,
  path: 'lanstock-data',
  path_with_namespace: 'group/sub/lanstock-data',
  namespace: { full_path: 'group/sub' },
  web_url: 'https://gitlab.com/group/sub/lanstock-data',
  default_branch: 'main'
});
const giteeRepo: GitRepoInfo = {
  ...ghRepo,
  provider: 'gitee',
  fullName: 'owner/lanstock-data',
  url: 'https://gitee.com/owner/lanstock-data'
};

type Call = { method: string; url: string; body: string | undefined; headers: Record<string, string> };
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function makeFetch(handler: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl: GitFetchLike = async (url, init) => {
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value);
    }
    const call = { method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? init.body : undefined, headers };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { calls, git: createGitService(impl) };
}

const identity = { name: '测试设备', email: 'lanstock+device@lanstock.local' };
const files = [
  { path: 'lanstock-images/aaa.json', contentBase64: Buffer.from('{"id":"aaa"}').toString('base64') },
  { path: 'lanstock-images/bbb.json', contentBase64: Buffer.from('{"id":"bbb"}').toString('base64') }
];

describe('Git 多文件单提交 API', () => {
  it('GitHub：一次 Tree/Commit/Ref 更新写入多个文件，返回新提交与创建/已存在列表', async () => {
    const { git, calls } = makeFetch((call) => {
      if (call.method === 'GET' && call.url.endsWith('/git/ref/heads/main')) return json({ object: { sha: 'head-sha' } });
      if (call.method === 'GET' && call.url.endsWith('/git/commits/head-sha')) return json({ tree: { sha: 'tree-sha' } });
      if (call.method === 'GET' && call.url.endsWith('/git/trees/tree-sha?recursive=1')) return json({ truncated: false, tree: [] });
      if (call.method === 'POST' && call.url.endsWith('/git/trees')) return json({ sha: 'new-tree-sha' });
      if (call.method === 'POST' && call.url.endsWith('/git/commits')) return json({ sha: 'new-commit-sha' });
      if (call.method === 'PATCH' && call.url.endsWith('/git/refs/heads/main')) return json({ object: { sha: 'new-commit-sha' } });
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const result = await git.putFiles!({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      message: 'sync: 立创主图 2 张',
      files,
      identity
    });
    expect(result).toEqual({
      commit: 'new-commit-sha',
      created: ['lanstock-images/aaa.json', 'lanstock-images/bbb.json'],
      existing: []
    });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.github.com/repos/octo-org/lanstock-data/git/ref/heads/main',
      'GET https://api.github.com/repos/octo-org/lanstock-data/git/commits/head-sha',
      'GET https://api.github.com/repos/octo-org/lanstock-data/git/trees/tree-sha?recursive=1',
      'POST https://api.github.com/repos/octo-org/lanstock-data/git/trees',
      'POST https://api.github.com/repos/octo-org/lanstock-data/git/commits',
      'PATCH https://api.github.com/repos/octo-org/lanstock-data/git/refs/heads/main'
    ]);
    expect(calls.some((c) => c.url.includes('/contents/'))).toBe(false);
    const treeBody = JSON.parse(calls[3].body!);
    expect(treeBody.base_tree).toBe('tree-sha');
    expect(treeBody.tree).toEqual([
      { path: 'lanstock-images/aaa.json', mode: '100644', type: 'blob', content: '{"id":"aaa"}' },
      { path: 'lanstock-images/bbb.json', mode: '100644', type: 'blob', content: '{"id":"bbb"}' }
    ]);
    expect(JSON.parse(calls[4].body!)).toMatchObject({
      message: 'sync: 立创主图 2 张',
      tree: 'new-tree-sha',
      parents: ['head-sha'],
      author: identity,
      committer: identity
    });
    expect(JSON.parse(calls[5].body!)).toEqual({ sha: 'new-commit-sha', force: false });
  });

  it('GitHub：Tree 中已存在的文件跳过，全部存在时不产生提交', async () => {
    const { git, calls } = makeFetch((call) => {
      if (call.method === 'GET' && call.url.includes('/git/ref/heads/main')) return json({ object: { sha: 'head-sha' } });
      if (call.method === 'GET' && call.url.includes('/git/commits/head-sha')) return json({ tree: { sha: 'tree-sha' } });
      if (call.method === 'GET' && call.url.includes('/git/trees/tree-sha')) {
        return json({
          truncated: false,
          tree: files.map((file) => ({ path: file.path, type: 'blob' }))
        });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const result = await git.putFiles!({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      message: 'sync: 立创主图 2 张',
      files
    });
    expect(result).toEqual({
      commit: null,
      created: [],
      existing: ['lanstock-images/aaa.json', 'lanstock-images/bbb.json']
    });
    expect(calls).toHaveLength(3);
  });

  it('GitHub：Ref 更新冲突时重新读取最新 Tree，仅创建尚未存在的文件', async () => {
    let treeGets = 0;
    const { git, calls } = makeFetch((call) => {
      if (call.method === 'GET' && call.url.includes('/git/ref/heads/main')) return json({ object: { sha: 'head-sha' } });
      if (call.method === 'GET' && call.url.includes('/git/commits/head-sha')) return json({ tree: { sha: 'tree-sha' } });
      if (call.method === 'GET' && call.url.includes('/git/trees/tree-sha')) {
        treeGets += 1;
        return json({
          truncated: false,
          tree: treeGets > 1 ? [{ path: 'lanstock-images/aaa.json', type: 'blob' }] : []
        });
      }
      if (call.method === 'POST' && call.url.endsWith('/git/trees')) return json({ sha: 'new-tree-sha' });
      if (call.method === 'POST' && call.url.endsWith('/git/commits')) return json({ sha: 'new-commit-sha' });
      if (call.method === 'PATCH' && call.url.endsWith('/git/refs/heads/main')) {
        const patchCalls = calls.filter((c) => c.method === 'PATCH').length;
        if (patchCalls === 1) return json({ message: 'Reference does not match expected value' }, 422);
        return json({ object: { sha: 'new-commit-sha' } });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const result = await git.putFiles!({
      provider: 'github',
      token: GH_TOKEN,
      repo: ghRepo,
      message: 'sync: 立创主图',
      files
    });
    expect(result).toEqual({
      commit: 'new-commit-sha',
      created: ['lanstock-images/bbb.json'],
      existing: ['lanstock-images/aaa.json']
    });
    const treePosts = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/git/trees'));
    expect(treePosts).toHaveLength(2);
    expect(JSON.parse(treePosts[1].body!).tree.map((entry: { path: string }) => entry.path)).toEqual([
      'lanstock-images/bbb.json'
    ]);
  });

  it('GitLab：列出目录后通过单次 Commits API 创建多个文件（base64 actions）', async () => {
    const { git, calls } = makeFetch((call) => {
      if (call.method === 'GET' && call.url.includes('/repository/tree')) {
        return json([{ path: 'lanstock-images/aaa.json', type: 'blob' }]);
      }
      if (call.method === 'POST' && call.url.endsWith('/repository/commits')) return json({ id: 'gl-commit-sha' });
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const result = await git.putFiles!({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: glRepo,
      message: 'sync: 立创主图',
      files,
      identity
    });
    expect(result).toEqual({
      commit: 'gl-commit-sha',
      created: ['lanstock-images/bbb.json'],
      existing: ['lanstock-images/aaa.json']
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('/projects/2/repository/tree?');
    expect(calls[0].url).toContain('path=lanstock-images');
    expect(calls[0].url).toContain('recursive=true');
    const body = JSON.parse(calls[1].body!);
    expect(body).toMatchObject({
      branch: 'main',
      commit_message: 'sync: 立创主图',
      author_name: identity.name,
      author_email: identity.email
    });
    expect(body.actions).toEqual([
      {
        action: 'create',
        file_path: 'lanstock-images/bbb.json',
        content: files[1].contentBase64,
        encoding: 'base64'
      }
    ]);
  });

  it('GitLab：全部已存在时不调用 Commits API；并发文件已存在导致失败时重读并重试', async () => {
    let treeCalls = 0;
    const { git, calls } = makeFetch((call) => {
      if (call.method === 'GET' && call.url.includes('/repository/tree')) {
        treeCalls += 1;
        if (treeCalls === 1) return json([{ path: 'lanstock-images/aaa.json', type: 'blob' }]);
        return json([
          { path: 'lanstock-images/aaa.json', type: 'blob' },
          { path: 'lanstock-images/bbb.json', type: 'blob' }
        ]);
      }
      if (call.method === 'POST' && call.url.endsWith('/repository/commits')) {
        return json({ message: 'A file with this name already exists' }, 400);
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const result = await git.putFiles!({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: glRepo,
      message: 'sync: 立创主图',
      files
    });
    expect(result).toEqual({
      commit: null,
      created: [],
      existing: ['lanstock-images/aaa.json', 'lanstock-images/bbb.json']
    });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(treeCalls).toBe(2);
  });

  it('Gitee 不支持批量提交；空文件列表与重复路径被拒绝', async () => {
    const { git, calls } = makeFetch(() => json({}));
    await expect(
      git.putFiles!({ provider: 'gitee', token: 'gitee-token', repo: giteeRepo, message: 'sync', files })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      git.putFiles!({ provider: 'github', token: GH_TOKEN, repo: ghRepo, message: 'sync', files: [] })
    ).rejects.toBeInstanceOf(GitServiceError);
    await expect(
      git.putFiles!({
        provider: 'github',
        token: GH_TOKEN,
        repo: ghRepo,
        message: 'sync',
        files: [files[0], files[0]]
      })
    ).rejects.toThrow(/重复路径/);
    expect(calls).toHaveLength(0);
  });

  it('GitLab：分页预算 100 页用尽后对未完整枚举的目录逐个 HEAD 精确判定，不因超过 1 万条截断漏判', async () => {
    const batchFiles = [
      { path: 'dir-a/existing.json', contentBase64: Buffer.from('{"a":1}').toString('base64') },
      { path: 'dir-b/new.json', contentBase64: Buffer.from('{"b":2}').toString('base64') }
    ];
    let treeCalls = 0;
    const headCalls: string[] = [];
    const { git, calls } = makeFetch((call) => {
      if (call.method === 'GET' && call.url.includes('/repository/tree')) {
        treeCalls += 1;
        const page = Number(new URL(call.url).searchParams.get('page') ?? '1');
        // 每个目录都返回整页 100 条，迫使分页预算在 100 页（10,000 条）处耗尽。
        return json(
          Array.from({ length: 100 }, (_, index) => ({
            path: `dir-a/page-${page}-${index}.json`,
            type: 'blob'
          }))
        );
      }
      if (call.method === 'HEAD' && call.url.includes('/repository/files/')) {
        headCalls.push(call.url);
        const decoded = decodeURIComponent(call.url);
        return new Response(null, { status: decoded.includes('/repository/files/dir-a/existing.json?') ? 200 : 404 });
      }
      if (call.method === 'POST' && call.url.endsWith('/repository/commits')) return json({ id: 'commit-after-head' });
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const result = await git.putFiles!({
      provider: 'gitlab',
      token: GL_TOKEN,
      repo: glRepo,
      message: 'sync: 大批量主图',
      files: batchFiles
    });
    expect(result).toEqual({
      commit: 'commit-after-head',
      created: ['dir-b/new.json'],
      existing: ['dir-a/existing.json']
    });
    expect(treeCalls).toBe(100);
    expect(headCalls).toHaveLength(2);
    expect(headCalls.every((url) => url.includes('?ref=main'))).toBe(true);
    const post = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/repository/commits'));
    expect(post).toHaveLength(1);
    const body = JSON.parse(post[0].body!);
    expect(body.actions).toEqual([
      {
        action: 'create',
        file_path: 'dir-b/new.json',
        content: batchFiles[1].contentBase64,
        encoding: 'base64'
      }
    ]);
  });

  it('批量校验不预解码 Base64 文本，仅 GitHub 构建 Tree 时按需解码', () => {
    const source = fs.readFileSync(new URL('../../server/git.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('contentText');
    expect(source).toContain('decodeBase64Utf8(file.contentBase64)');
    expect(source).toContain("method: 'HEAD'");
    expect(source).toContain('completeDirectories');
  });

  it('写入请求接入 AbortSignal：客户端断开后立即停止后续分页/HEAD/提交上游请求', async () => {
    let calls = 0;
    const git = createGitService(async (_url, init) => {
      calls += 1;
      if (calls === 1) {
        return json(Array.from({ length: 100 }, (_, index) => ({ path: `dir/page-${index}.json`, type: 'blob' })));
      }
      return await new Promise<Response>((_, reject) => {
        if (init?.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const controller = new AbortController();
    const pending = git.putFiles!(
      {
        provider: 'gitlab',
        token: GL_TOKEN,
        repo: glRepo,
        message: 'sync: abort test',
        files: [{ path: 'dir/target.json', contentBase64: 'e30=' }]
      },
      { signal: controller.signal }
    );
    await vi.waitFor(() => expect(calls).toBe(2));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 499, code: 'NETWORK' });
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    expect(calls).toBe(2);
  });
});
