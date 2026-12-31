/**
 * 本地模拟 GitHub REST 上游（仅用于跨端联调/自动化测试）。
 * 实现 LanStock 同步所需的最小接口：/user、/user/repos、/repos/{owner}/{repo}、
 * /repos/{owner}/{repo}/contents/{path}（GET/PUT）。数据只保存在内存中。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const FAKE_GIT_DEFAULT_TOKEN = 'ghp_e2e_cross_device_token_2026';

export function createFakeGitServer(options = {}) {
  const owner = options.owner ?? 'lan-dev';
  const validToken = options.validToken ?? FAKE_GIT_DEFAULT_TOKEN;
  const repos = new Map();
  const requests = [];

  function repoPayload(repo) {
    return {
      id: repo.id,
      name: repo.name,
      full_name: `${owner}/${repo.name}`,
      private: true,
      owner: { login: owner },
      default_branch: 'main',
      html_url: `https://github.com/${owner}/${repo.name}`,
      description: repo.description
    };
  }

  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 30 * 1024 * 1024) reject(new Error('payload too large'));
      });
      req.on('error', reject);
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          reject(new Error('invalid json'));
        }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, at: Date.now() });
    try {
      if (url.pathname === '/__health') {
        send(res, 200, { ok: true, repos: [...repos.keys()] });
        return;
      }
      const auth = req.headers.authorization ?? '';
      if (auth !== `Bearer ${validToken}`) {
        send(res, 401, { message: 'Bad credentials' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/user') {
        send(res, 200, {
          login: owner,
          name: 'Lan Dev',
          avatar_url: 'https://avatars.githubusercontent.com/u/1',
          html_url: `https://github.com/${owner}`
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/user/repos') {
        const body = await readJson(req);
        const name = typeof body.name === 'string' ? body.name : '';
        if (!name) {
          send(res, 422, { message: 'name is missing' });
          return;
        }
        if (repos.has(name)) {
          send(res, 422, { message: `Repository creation failed. name already exists on this account: ${name}` });
          return;
        }
        const repo = { name, id: String(1000 + repos.size + 1), description: body.description ?? '', files: new Map(), counter: 0 };
        repos.set(name, repo);
        send(res, 201, repoPayload(repo));
        return;
      }

      const repoMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/);
      if (req.method === 'GET' && repoMatch) {
        const repo = repos.get(decodeURIComponent(repoMatch[2]));
        if (!repo || decodeURIComponent(repoMatch[1]) !== owner) {
          send(res, 404, { message: 'Not Found' });
          return;
        }
        send(res, 200, repoPayload(repo));
        return;
      }

      const contentsMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
      if (contentsMatch) {
        const repo = repos.get(decodeURIComponent(contentsMatch[2]));
        if (!repo || decodeURIComponent(contentsMatch[1]) !== owner) {
          send(res, 404, { message: 'Not Found' });
          return;
        }
        const filePath = contentsMatch[3]
          .split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/');
        if (req.method === 'GET') {
          const file = repo.files.get(filePath);
          if (!file) {
            send(res, 404, { message: 'Not Found' });
            return;
          }
          send(res, 200, {
            type: 'file',
            encoding: 'base64',
            name: filePath.split('/').pop(),
            path: filePath,
            content: Buffer.from(file.content, 'utf8').toString('base64'),
            sha: file.version
          });
          return;
        }
        if (req.method === 'PUT') {
          const body = await readJson(req);
          const existing = repo.files.get(filePath);
          const suppliedSha = typeof body.sha === 'string' && body.sha.trim() ? body.sha.trim() : null;
          if (existing && !suppliedSha) {
            send(res, 422, { message: 'Invalid request. "sha" wasn\'t supplied.' });
            return;
          }
          if (existing && suppliedSha !== existing.version) {
            send(res, 409, { message: `${filePath} is at ${existing.version} but expected ${suppliedSha}` });
            return;
          }
          if (!existing && suppliedSha) {
            send(res, 409, { message: `${filePath} does not exist; sha not expected` });
            return;
          }
          if (typeof body.content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.content.replace(/\s+/g, ''))) {
            send(res, 422, { message: 'content is not valid Base64' });
            return;
          }
          const content = Buffer.from(body.content.replace(/\s+/g, ''), 'base64').toString('utf8');
          const version = crypto.createHash('sha1').update(`${filePath}:${content}:${++repo.counter}`).digest('hex');
          repo.files.set(filePath, { content, version, message: body.message ?? '' });
          send(res, existing ? 200 : 201, {
            content: { sha: version, path: filePath },
            commit: { sha: `commit-${repo.counter}` }
          });
          return;
        }
      }

      send(res, 404, { message: 'Not Found' });
    } catch (error) {
      send(res, 500, { message: error instanceof Error ? error.message : 'fake server error' });
    }
  });

  return {
    server,
    repos,
    requests,
    validToken,
    async start(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
      });
      return server.address().port;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => { server.close(() => resolve()); });
    }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const portArgIndex = process.argv.indexOf('--port');
  const port = portArgIndex >= 0 ? Number(process.argv[portArgIndex + 1]) : 19555;
  const fake = createFakeGitServer();
  const actualPort = await fake.start(port, '127.0.0.1');
  console.log(`FAKE_GIT_LISTENING http://127.0.0.1:${actualPort}`);
}
