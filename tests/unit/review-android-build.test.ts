import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error -- scripts/*.mjs 构建脚本没有类型声明文件
import * as buildAndroidModule from '../../scripts/build-android.mjs';
// @ts-expect-error -- scripts/*.mjs 联调脚本没有类型声明文件
import * as e2eModule from '../../scripts/e2e-cross-device.mjs';

interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: unknown;
}

type RunCommand = (command: string, commandArgs: string[], options?: CommandOptions) => void;

interface BuildAndroidScript {
  GIT_BASE_OVERRIDE_ENV_KEYS: string[];
  E2E_BUILD_FLAG_KEY: string;
  E2E_GIT_BASE_URL: string;
  redactCommandArgs(commandArgs: Array<string | number>): string[];
  validateLocalAndroidEnv(text: string): { ok: boolean; problems: string[] };
  assertSafeLocalAndroidEnv(envFile?: string): void;
  ensureKeystore(options?: {
    androidDir?: string;
    propertiesFile?: string;
    keystoreDir?: string;
    runCommand?: RunCommand;
    keytool?: string;
  }): void;
  assertReleaseHardening(options?: {
    capConfig?: string;
    manifest?: string;
    envLocal?: string;
    checkLocalEnv?: boolean;
  }): void;
  buildWebEnv(baseEnv?: NodeJS.ProcessEnv, options?: { e2e?: boolean }): NodeJS.ProcessEnv;
  webBuildInvocation(options?: {
    e2e?: boolean;
    env?: NodeJS.ProcessEnv;
  }): { command: string; args: string[]; options: { env: NodeJS.ProcessEnv } };
  run(command: string, commandArgs: string[], options?: CommandOptions): void;
  runBatOrExe(command: string, commandArgs: string[], options?: CommandOptions): void;
}

interface E2eScript {
  E2E_PACKAGE: string;
  RELEASE_PACKAGE: string;
  assertE2eApkPackage(apkPackage: string | null | undefined, warn?: (message: string) => void): boolean;
  assertE2eDeviceTarget(qemu: string, bootQemu: string, env?: Record<string, string | undefined>): boolean;
  assertE2ePackage(packageName: string): string;
  pmClearArgs(packageName: string): string[];
}

const buildAndroid = buildAndroidModule as unknown as BuildAndroidScript;
const e2e = e2eModule as unknown as E2eScript;

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fsp.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(label: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `lanstock-review-android-${label}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeTempFile(dir: string, name: string, content: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf8');
  return filePath;
}

function captureConsoleLog(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(' '));
  });
  return { logs, restore: () => spy.mockRestore() };
}

function readProperty(text: string, key: string): string {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text);
  return match?.[1] ?? '';
}

function findSystemKeytool(): string | null {
  let command: string | null = null;
  if (process.env.JAVA_HOME) {
    const candidate = path.join(
      process.env.JAVA_HOME,
      'bin',
      process.platform === 'win32' ? 'keytool.exe' : 'keytool'
    );
    if (fs.existsSync(candidate)) command = candidate;
  }
  if (!command) command = 'keytool';
  const probe = spawnSync(command, ['-help'], { stdio: 'ignore' });
  return probe.status === 0 ? command : null;
}

const systemKeytool = findSystemKeytool();

describe('redactCommandArgs：keytool 口令参数一律脱敏为 ***', () => {
  interface RedactCase {
    name: string;
    args: string[];
    expected: string[];
    secrets: string[];
  }

  const cases: RedactCase[] = [
    {
      name: '-storepass 后跟明文值',
      args: ['-genkeypair', '-alias', 'lanstock', '-storepass', 'store-secret-A1'],
      expected: ['-genkeypair', '-alias', 'lanstock', '-storepass', '***'],
      secrets: ['store-secret-A1']
    },
    {
      name: '-keypass 后跟明文值',
      args: ['-keypass', 'key-secret-B2', '-validity', '10000'],
      expected: ['-keypass', '***', '-validity', '10000'],
      secrets: ['key-secret-B2']
    },
    {
      name: ':env 形式（环境变量名同样不显示）',
      args: ['-storepass:env', 'LANSTOCK_KS_PASS', '-keypass:env', 'LANSTOCK_KEY_PASS'],
      expected: ['-storepass:env', '***', '-keypass:env', '***'],
      secrets: ['LANSTOCK_KS_PASS', 'LANSTOCK_KEY_PASS']
    },
    {
      name: ':file 形式',
      args: ['-storepass:file', 'C:\\tmp\\store-pass.txt', '-keypass:file', '/tmp/key-pass.txt'],
      expected: ['-storepass:file', '***', '-keypass:file', '***'],
      secrets: ['C:\\tmp\\store-pass.txt', '/tmp/key-pass.txt']
    },
    {
      name: ':value 形式',
      args: ['-storepass:value', 'literal-secret-C3', '-keypass:value', 'literal-key-secret-D4'],
      expected: ['-storepass:value', '***', '-keypass:value', '***'],
      secrets: ['literal-secret-C3', 'literal-key-secret-D4']
    },
    {
      name: '= 内联形式（含 :env/:file/:value 修饰符）',
      args: [
        '-storepass=inline-secret-E5',
        '-keypass:env=INLINE_ENV_NAME',
        '-storepass:file=inline-pass.txt',
        '-keypass:value=inline-value-secret'
      ],
      expected: ['-storepass=***', '-keypass:env=***', '-storepass:file=***', '-keypass:value=***'],
      secrets: ['inline-secret-E5', 'INLINE_ENV_NAME', 'inline-pass.txt', 'inline-value-secret']
    },
    {
      name: '大小写混合的参数与内联形式',
      args: ['-StorePass', 'MixedCaseStore', '-KeYpAsS:EnV', 'MixedCaseEnv', '-STOREPASS:FILE=pass.txt', '-KEYPASS=VALUE'],
      expected: ['-StorePass', '***', '-KeYpAsS:EnV', '***', '-STOREPASS:FILE=***', '-KEYPASS=***'],
      secrets: ['MixedCaseStore', 'MixedCaseEnv', 'pass.txt', 'VALUE']
    },
    {
      name: 'keytool importkeystore 的 src/dest 口令参数',
      args: [
        '-importkeystore',
        '-srcstorepass',
        'src-store-secret',
        '-deststorepass:env',
        'DEST_STORE_ENV',
        '-srckeypass=src-key-secret',
        '-destkeypass:file=dest-key.txt'
      ],
      expected: [
        '-importkeystore',
        '-srcstorepass',
        '***',
        '-deststorepass:env',
        '***',
        '-srckeypass=***',
        '-destkeypass:file=***'
      ],
      secrets: ['src-store-secret', 'DEST_STORE_ENV', 'src-key-secret', 'dest-key.txt']
    },
    {
      name: '值内包含 = 或空格时整体脱敏',
      args: ['-storepass', 'abc=def ghi', '-keypass=xyz=123'],
      expected: ['-storepass', '***', '-keypass=***'],
      secrets: ['abc=def ghi', 'xyz=123']
    },
    {
      name: '重复出现的口令参数逐个脱敏',
      args: ['-storepass', 'one-secret', '-storepass:env', 'ENV_SECRET_TWO', '-storepass', 'three-secret'],
      expected: ['-storepass', '***', '-storepass:env', '***', '-storepass', '***'],
      secrets: ['one-secret', 'ENV_SECRET_TWO', 'three-secret']
    },
    {
      name: '不含口令的普通参数保持原样',
      args: [
        '-genkeypair',
        '-keystore',
        '/tmp/lanstock-release.jks',
        '-storetype',
        'PKCS12',
        '-alias',
        'lanstock',
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-dname',
        'CN=LanStock, O=LanStock',
        'verify',
        '--verbose'
      ],
      expected: [
        '-genkeypair',
        '-keystore',
        '/tmp/lanstock-release.jks',
        '-storetype',
        'PKCS12',
        '-alias',
        'lanstock',
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-dname',
        'CN=LanStock, O=LanStock',
        'verify',
        '--verbose'
      ],
      secrets: []
    }
  ];

  it.each(cases)('$name', ({ args, expected, secrets }) => {
    const original = [...args];
    const redacted = buildAndroid.redactCommandArgs(args);
    expect(redacted).toEqual(expected);
    expect(args).toEqual(original);
    const output = redacted.join(' ');
    for (const secret of secrets) expect(output).not.toContain(secret);
    if (secrets.length > 0) expect(redacted.some((arg) => arg.includes('***'))).toBe(true);
  });
});

describe('run：命令日志与异常信息同样脱敏', () => {
  it('成功执行时日志只显示 ***，普通参数保持原样', async () => {
    const dir = await makeTempDir('run-log');
    const script = await writeTempFile(dir, 'ok.mjs', 'process.exit(0);\n');
    const { logs, restore } = captureConsoleLog();
    try {
      buildAndroid.run(process.execPath, [
        script,
        '-storepass',
        'LOG_SECRET_STORE_1',
        '-keypass=LOG_SECRET_KEY_2',
        '-storepass:env',
        'LOG_ENV_SECRET_3',
        '-alias',
        'lanstock'
      ]);
    } finally {
      restore();
    }
    const output = logs.join('\n');
    expect(output).toContain('-storepass ***');
    expect(output).toContain('-keypass=***');
    expect(output).toContain('-storepass:env ***');
    expect(output).toContain('-alias lanstock');
    for (const secret of ['LOG_SECRET_STORE_1', 'LOG_SECRET_KEY_2', 'LOG_ENV_SECRET_3']) {
      expect(output).not.toContain(secret);
    }
  });

  it('命令非零退出时异常消息与日志都不泄露口令', async () => {
    const dir = await makeTempDir('run-fail');
    const script = await writeTempFile(dir, 'fail.mjs', 'process.exit(7);\n');
    const { logs, restore } = captureConsoleLog();
    let caught: Error | null = null;
    try {
      buildAndroid.run(process.execPath, [
        script,
        '-storepass',
        'FAIL_SECRET_STORE',
        '-keypass:env',
        'FAIL_ENV_SECRET'
      ]);
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      restore();
    }
    expect(caught).not.toBeNull();
    const message = caught?.message ?? '';
    expect(message).toContain('命令失败（7）');
    expect(message).toContain('-storepass ***');
    expect(message).toContain('-keypass:env ***');
    const combined = `${message}\n${logs.join('\n')}`;
    expect(combined).not.toContain('FAIL_SECRET_STORE');
    expect(combined).not.toContain('FAIL_ENV_SECRET');
  });

  it('命令无法启动时异常消息也不泄露口令', async () => {
    const dir = await makeTempDir('run-spawn-error');
    const missing = path.join(dir, process.platform === 'win32' ? 'missing-keytool.exe' : 'missing-keytool');
    const { logs, restore } = captureConsoleLog();
    let caught: Error | null = null;
    try {
      buildAndroid.run(missing, ['-storepass', 'SPAWN_SECRET_STORE', '-keypass', 'SPAWN_SECRET_KEY']);
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      restore();
    }
    expect(caught).not.toBeNull();
    const message = caught?.message ?? '';
    expect(message).toContain('命令无法启动');
    expect(message).toContain('-storepass ***');
    expect(message).toContain('-keypass ***');
    const combined = `${message}\n${logs.join('\n')}`;
    expect(combined).not.toContain('SPAWN_SECRET_STORE');
    expect(combined).not.toContain('SPAWN_SECRET_KEY');
  });

  it('runBatOrExe：Windows 下带空格路径的 .bat 及带空格参数可正确执行', async () => {
    if (process.platform !== 'win32') return;
    const dir = await makeTempDir('bat space');
    const bat = await writeTempFile(
      path.join(dir, '工具 目录'),
      'echo-args.bat',
      '@echo off\r\necho %* > "%~dp0args.txt"\r\n'
    );
    const { restore } = captureConsoleLog();
    try {
      buildAndroid.runBatOrExe(bat, ['verify', '--verbose', 'C:\\path with space\\app apk']);
    } finally {
      restore();
    }
    const output = await fsp.readFile(path.join(path.dirname(bat), 'args.txt'), 'utf8');
    expect(output).toContain('verify');
    expect(output).toContain('--verbose');
    expect(output).toContain('C:\\path with space\\app apk');
  });
});

describe('validateLocalAndroidEnv：仅允许 OAuth Client ID 覆盖键', () => {
  it('接受注释、空行、合法 OAuth 键（含 export、CRLF 与空白）', () => {
    const text = [
      '# 正式构建允许的 OAuth 覆盖',
      '',
      'VITE_GITHUB_OAUTH_CLIENT_ID=github-client-id-123.apps.googleusercontent.com',
      'VITE_GITLAB_OAUTH_CLIENT_ID = "gitlab-client-id-456"',
      '  export VITE_GITHUB_OAUTH_CLIENT_ID=override-client-id-789',
      '   '
    ].join('\r\n');
    expect(buildAndroid.validateLocalAndroidEnv(text)).toEqual({ ok: true, problems: [] });
    expect(buildAndroid.validateLocalAndroidEnv('')).toEqual({ ok: true, problems: [] });
    expect(buildAndroid.validateLocalAndroidEnv('# only comment\n\n')).toEqual({ ok: true, problems: [] });
  });

  it.each([
    'VITE_GIT_API_BASE_GITHUB',
    'VITE_GIT_API_BASE_GITEE',
    'VITE_LANSTOCK_E2E',
    'VITE_LANSTOCK_DEVICE',
    'VITE_LANSTOCK_GIT_API_BASE_GITHUB',
    'VITE_GITHUB_OAUTH_CLIENT_SECRET',
    'vite_github_oauth_client_id',
    'UNKNOWN_KEY'
  ])('拒绝不允许的键 %s，问题列表只含键名', (key) => {
    const secretValue = 'http://127.0.0.1:19555/SECRET_ENV_VALUE_9f8e7d';
    const result = buildAndroid.validateLocalAndroidEnv(`# comment\n${key}=${secretValue}\n`);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([key]);
    expect(result.problems.join('\n')).not.toContain(secretValue);
    expect(result.problems.join('\n')).not.toContain('127.0.0.1:19555');
  });

  it('非法行只报告行号，混合问题按行顺序报告且不回显任何值', () => {
    const text = [
      '# comment',
      'not-a-valid-line SECRET_LINE_MARKER',
      '',
      'VITE_GITHUB_OAUTH_CLIENT_ID: SECRET_COLON_MARKER',
      '=SECRET_EMPTY_KEY_MARKER',
      'VITE_GITHUB_OAUTH_CLIENT_ID=valid-value',
      'VITE_GIT_API_BASE_GITHUB=http://127.0.0.1:19555/SECRET_URL_MARKER',
      'export VITE_GIT_API_BASE_GITEE=https://example.invalid/SECRET_GITEE_MARKER',
      'VITE_LANSTOCK_PROFILE=SECRET_LANSTOCK_MARKER',
      'VITE_GITLAB_OAUTH_CLIENT_ID=valid-gitlab-value'
    ].join('\n');
    const result = buildAndroid.validateLocalAndroidEnv(text);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      '第 2 行不是有效的 KEY=VALUE 配置',
      '第 4 行不是有效的 KEY=VALUE 配置',
      '第 5 行不是有效的 KEY=VALUE 配置',
      'VITE_GIT_API_BASE_GITHUB',
      'VITE_GIT_API_BASE_GITEE',
      'VITE_LANSTOCK_PROFILE'
    ]);
    const rendered = result.problems.join('\n');
    for (const marker of [
      'SECRET_LINE_MARKER',
      'SECRET_COLON_MARKER',
      'SECRET_EMPTY_KEY_MARKER',
      'SECRET_URL_MARKER',
      'SECRET_GITEE_MARKER',
      'SECRET_LANSTOCK_MARKER'
    ]) {
      expect(rendered).not.toContain(marker);
    }
  });
});

describe('assertSafeLocalAndroidEnv：只使用临时文件，不触碰真实 .env.android.local', () => {
  it('文件不存在时通过', async () => {
    const dir = await makeTempDir('env-missing');
    expect(() => buildAndroid.assertSafeLocalAndroidEnv(path.join(dir, '.env.android.local'))).not.toThrow();
  });

  it('合法 OAuth 文件通过', async () => {
    const dir = await makeTempDir('env-valid');
    const file = await writeTempFile(
      dir,
      '.env.android.local',
      '# 临时测试文件\nVITE_GITHUB_OAUTH_CLIENT_ID=test-github-client-id\nVITE_GITLAB_OAUTH_CLIENT_ID=test-gitlab-client-id\n'
    );
    expect(() => buildAndroid.assertSafeLocalAndroidEnv(file)).not.toThrow();
  });

  it.each(['VITE_GIT_API_BASE_GITHUB', 'VITE_GIT_API_BASE_GITEE', 'VITE_LANSTOCK_E2E', 'VITE_LANSTOCK_DEVICE'])(
    '含 %s 时抛错，错误信息只含允许键名与被拒绝的键名，不回显值',
    async (key) => {
      const dir = await makeTempDir('env-reject-key');
      const marker = 'http://127.0.0.1:19555/ASSERT_SECRET_MARKER';
      const file = await writeTempFile(
        dir,
        '.env.android.local',
        `VITE_GITHUB_OAUTH_CLIENT_ID=ok-client-id\n${key}=${marker}\n`
      );
      let caught: Error | null = null;
      try {
        buildAndroid.assertSafeLocalAndroidEnv(file);
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }
      expect(caught).not.toBeNull();
      const message = caught?.message ?? '';
      expect(message).toContain('VITE_GITHUB_OAUTH_CLIENT_ID');
      expect(message).toContain('VITE_GITLAB_OAUTH_CLIENT_ID');
      expect(message).toContain(key);
      expect(message).toContain('build:android:e2e');
      expect(message).not.toContain(marker);
      expect(message).not.toContain('127.0.0.1:19555');
    }
  );

  it('非法行报错只含行号，不回显该行内容', async () => {
    const dir = await makeTempDir('env-reject-line');
    const marker = 'SECRET_MALFORMED_LINE_MARKER';
    const file = await writeTempFile(
      dir,
      '.env.android.local',
      `# header\nthis is not a valid config line ${marker}\n`
    );
    let caught: Error | null = null;
    try {
      buildAndroid.assertSafeLocalAndroidEnv(file);
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    }
    expect(caught).not.toBeNull();
    const message = caught?.message ?? '';
    expect(message).toContain('第 2 行');
    expect(message).not.toContain(marker);
    expect(message).not.toContain('this is not a valid config line');
  });
});

describe('assertReleaseHardening：正式构建前的安全加固断言（临时夹具）', () => {
  interface HardeningFixtureOptions {
    config?: unknown;
    manifest?: string;
    envText?: string | null;
  }

  async function createHardeningFixtures(dir: string, options: HardeningFixtureOptions = {}) {
    const config = options.config ?? {
      appId: 'cn.lanstock.app',
      android: { webContentsDebuggingEnabled: false }
    };
    const capConfig = await writeTempFile(dir, 'capacitor.config.json', `${JSON.stringify(config, null, 2)}\n`);
    const manifest = await writeTempFile(
      dir,
      'AndroidManifest.xml',
      options.manifest ??
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n' +
          '  <application android:label="@string/app_name" android:usesCleartextTraffic="false" />\n' +
          '</manifest>\n'
    );
    const envLocal = path.join(dir, '.env.android.local');
    if (options.envText !== null) {
      await fsp.writeFile(
        envLocal,
        options.envText ?? 'VITE_GITHUB_OAUTH_CLIENT_ID=test-oauth-client-id\n',
        'utf8'
      );
    }
    return { capConfig, manifest, envLocal };
  }

  it('合法配置通过（含 .env.android.local 不存在的情况）', async () => {
    const dir = await makeTempDir('hardening-ok');
    const fixtures = await createHardeningFixtures(dir);
    expect(() => buildAndroid.assertReleaseHardening(fixtures)).not.toThrow();

    const dirWithoutEnv = await makeTempDir('hardening-no-env');
    const fixturesWithoutEnv = await createHardeningFixtures(dirWithoutEnv, { envText: null });
    expect(fs.existsSync(fixturesWithoutEnv.envLocal)).toBe(false);
    expect(() => buildAndroid.assertReleaseHardening(fixturesWithoutEnv)).not.toThrow();
  });

  it('拒绝开启 WebView 调试的配置', async () => {
    const dir = await makeTempDir('hardening-debug');
    const fixtures = await createHardeningFixtures(dir, {
      config: { appId: 'cn.lanstock.app', android: { webContentsDebuggingEnabled: true } }
    });
    expect(() => buildAndroid.assertReleaseHardening(fixtures)).toThrowError(/WebView 调试/);
  });

  it('拒绝允许明文流量的 AndroidManifest', async () => {
    const dir = await makeTempDir('hardening-cleartext');
    const manifest =
      '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n' +
      '  <application android:label="@string/app_name"\n' +
      '    android:usesCleartextTraffic="true" />\n' +
      '</manifest>\n';
    const fixtures = await createHardeningFixtures(dir, { manifest });
    expect(() => buildAndroid.assertReleaseHardening(fixtures)).toThrowError(/明文流量/);
  });

  it.each(['VITE_GIT_API_BASE_GITHUB', 'VITE_GIT_API_BASE_GITEE', 'VITE_LANSTOCK_E2E', 'VITE_LANSTOCK_DEVICE'])(
    '拒绝含 %s 的临时环境文件，错误信息不回显值',
    async (key) => {
      const dir = await makeTempDir('hardening-env');
      const marker = 'http://127.0.0.1:19555/HARDENING_SECRET_MARKER';
      const fixtures = await createHardeningFixtures(dir, {
        envText: `VITE_GITHUB_OAUTH_CLIENT_ID=ok-client-id\n${key}=${marker}\n`
      });
      let caught: Error | null = null;
      try {
        buildAndroid.assertReleaseHardening(fixtures);
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }
      expect(caught).not.toBeNull();
      const message = caught?.message ?? '';
      expect(message).toContain(key);
      expect(message).not.toContain(marker);
      expect(message).not.toContain('127.0.0.1:19555');
    }
  );

  it('checkLocalEnv=false 时跳过环境文件检查（E2E 模式），但仍拦截调试与明文', async () => {
    const dir = await makeTempDir('hardening-e2e-mode');
    const fixtures = await createHardeningFixtures(dir, {
      envText: 'VITE_GIT_API_BASE_GITHUB=http://127.0.0.1:19555\n'
    });
    expect(() => buildAndroid.assertReleaseHardening({ ...fixtures, checkLocalEnv: false })).not.toThrow();

    const debugFixtures = await createHardeningFixtures(dir, {
      config: { appId: 'cn.lanstock.app', android: { webContentsDebuggingEnabled: true } },
      envText: 'VITE_GIT_API_BASE_GITHUB=http://127.0.0.1:19555\n'
    });
    expect(() => buildAndroid.assertReleaseHardening({ ...debugFixtures, checkLocalEnv: false })).toThrowError(
      /WebView 调试/
    );
  });
});

describe('Android 构建环境：正式构建不可能启用 Git 基址覆盖（N14）', () => {
  const FAKE_GITHUB = 'https://git-override.example.invalid';
  const FAKE_GITEE = 'https://gitee-override.example.invalid';
  const FAKE_GITLAB = 'https://gitlab-override.example.invalid';
  const OVERRIDE_KEYS = ['VITE_GIT_API_BASE_GITHUB', 'VITE_GIT_API_BASE_GITEE', 'VITE_GIT_API_BASE_GITLAB'];

  function pollutedEnv(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      VITE_LANSTOCK_E2E: 'true',
      VITE_GIT_API_BASE_GITHUB: FAKE_GITHUB,
      VITE_GIT_API_BASE_GITEE: FAKE_GITEE,
      VITE_GIT_API_BASE_GITLAB: FAKE_GITLAB,
      VITE_TARGET: 'android',
      UNRELATED: 'keep-me'
    };
  }

  it('导出的键名与桥接约定一致', () => {
    expect(buildAndroid.E2E_BUILD_FLAG_KEY).toBe('VITE_LANSTOCK_E2E');
    expect(buildAndroid.E2E_GIT_BASE_URL).toBe('http://127.0.0.1:19555');
    expect(buildAndroid.GIT_BASE_OVERRIDE_ENV_KEYS).toEqual(OVERRIDE_KEYS);
  });

  it('正式构建：显式置空联调标志与全部 Git 基址覆盖，即使外层进程环境已污染', () => {
    const base = pollutedEnv();
    const env = buildAndroid.buildWebEnv(base, { e2e: false });
    expect(env.VITE_LANSTOCK_E2E).toBe('');
    for (const key of OVERRIDE_KEYS) expect(env[key]).toBe('');
    expect(env.VITE_TARGET).toBe('android');
    expect(env.UNRELATED).toBe('keep-me');
    // 不修改调用方传入的环境对象。
    expect(base.VITE_LANSTOCK_E2E).toBe('true');
    expect(base.VITE_GIT_API_BASE_GITHUB).toBe(FAKE_GITHUB);
  });

  it('默认参数即正式构建：buildWebEnv() 读取 process.env 时同样清除覆盖，且不修改真实 process.env', () => {
    const before = { ...process.env };
    const env = buildAndroid.buildWebEnv();
    expect(env.VITE_LANSTOCK_E2E).toBe('');
    for (const key of OVERRIDE_KEYS) expect(env[key]).toBe('');
    expect(process.env).toEqual(before);
  });

  it('联调构建：只开启联调标志与本地 GitHub 模拟地址，其余平台覆盖被清空', () => {
    const env = buildAndroid.buildWebEnv(pollutedEnv(), { e2e: true });
    expect(env.VITE_LANSTOCK_E2E).toBe('true');
    expect(env.VITE_GIT_API_BASE_GITHUB).toBe('http://127.0.0.1:19555');
    expect(env.VITE_GIT_API_BASE_GITEE).toBe('');
    expect(env.VITE_GIT_API_BASE_GITLAB).toBe('');
    expect(env.UNRELATED).toBe('keep-me');
  });

  it('webBuildInvocation：正式构建交给 Vite 的环境不含任何覆盖地址，联调构建才带联调标志', () => {
    const release = buildAndroid.webBuildInvocation({ e2e: false, env: pollutedEnv() });
    expect(release.command).toBe(process.execPath);
    expect(release.args).toEqual(expect.arrayContaining(['build', '--mode', 'android', '--outDir', 'dist-android', '--emptyOutDir']));
    expect(release.args[0]).toMatch(/vite[\\/]bin[\\/]vite\.js$/);
    expect(release.options.env.VITE_LANSTOCK_E2E).toBe('');
    for (const key of OVERRIDE_KEYS) expect(release.options.env[key]).toBe('');
    expect(JSON.stringify(release.options.env)).not.toContain('override.example.invalid');
    expect(JSON.stringify(release.options.env)).not.toContain('127.0.0.1:19555');

    const e2e = buildAndroid.webBuildInvocation({ e2e: true, env: pollutedEnv() });
    expect(e2e.options.env.VITE_LANSTOCK_E2E).toBe('true');
    expect(e2e.options.env.VITE_GIT_API_BASE_GITHUB).toBe('http://127.0.0.1:19555');
    expect(e2e.options.env.VITE_GIT_API_BASE_GITEE).toBe('');
    expect(e2e.options.env.VITE_GIT_API_BASE_GITLAB).toBe('');
    expect(JSON.stringify(e2e.options.env)).not.toContain('override.example.invalid');
  });

  it('主流程接线：Vite 构建使用 webBuildInvocation（携带正式/联调环境），不再直接调用裸 Vite', () => {
    const source = fs.readFileSync(new URL('../../scripts/build-android.mjs', import.meta.url), 'utf8');
    expect(source).toContain('const viteBuild = webBuildInvocation({ e2e: isE2e });');
    expect(source).toContain('run(viteBuild.command, viteBuild.args, viteBuild.options);');
    expect(source).not.toContain("run(process.execPath, [VITE_CLI, 'build'");
  });

  it('桥接读取覆盖前必须检查联调标志，正式构建的 Git 基址只来自官方默认值', () => {
    const source = fs.readFileSync(new URL('../../src/lib/native/android-bridge.ts', import.meta.url), 'utf8');
    expect(source).toContain("if (e2eFlag !== 'true') return {};");
    expect(source).toContain('import.meta.env.VITE_LANSTOCK_E2E,');
    expect(source).toContain('import.meta.env.VITE_GIT_API_BASE_GITHUB,');
  });

  it('verify-release：Android 包校验拒绝联调开关与 Git 基址覆盖残留，并要求官方基址', () => {
    const source = fs.readFileSync(new URL('../../scripts/verify-release.mjs', import.meta.url), 'utf8');
    expect(source).toContain("['VITE_LANSTOCK_E2E', '联调构建开关']");
    expect(source).toContain("['VITE_GIT_API_BASE_', 'Git API 基址覆盖配置']");
    expect(source).toContain("['localhost:19555', '联调测试地址']");
    expect(source).toContain("bridgeText.includes('https://api.github.com')");
  });
});

describe('ensureKeystore：临时目录内的签名密钥生成与口令保护', () => {
  it('首次生成：口令只进入子进程环境变量，不出现在参数/日志中，properties 以 0600 写入', async () => {
    const dir = await makeTempDir('keystore-fake');
    const androidDir = path.join(dir, 'android');
    await fsp.mkdir(androidDir, { recursive: true });
    const keystoreDir = path.join(androidDir, 'keystore');
    const propertiesFile = path.join(androidDir, 'keystore.properties');
    const keystoreFile = path.join(keystoreDir, 'lanstock-release.jks');
    const calls: Array<{ command: string; args: string[]; options?: CommandOptions }> = [];
    const beforeKs = process.env.LANSTOCK_KS_PASS;
    const beforeKey = process.env.LANSTOCK_KEY_PASS;
    const { logs, restore: restoreLog } = captureConsoleLog();
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    const chmodSpy = vi.spyOn(fs, 'chmodSync');
    try {
      buildAndroid.ensureKeystore({
        androidDir,
        propertiesFile,
        keystoreDir,
        keytool: 'fake-keytool',
        runCommand: (command, args, options) => {
          calls.push({ command, args, options });
          const target = args[args.indexOf('-keystore') + 1];
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, 'FAKE-KEYSTORE-CONTENT');
        }
      });
      const propertyWrites = writeSpy.mock.calls.filter((call) => String(call[0]) === propertiesFile);
      expect(propertyWrites).toHaveLength(1);
      expect(propertyWrites[0]?.[2]).toEqual(expect.objectContaining({ encoding: 'ascii', mode: 0o600 }));
      expect(
        chmodSpy.mock.calls.some(([target, mode]) => String(target) === propertiesFile && Number(mode) === 0o600)
      ).toBe(true);
    } finally {
      restoreLog();
      writeSpy.mockRestore();
      chmodSpy.mockRestore();
    }

    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error('ensureKeystore 未调用 keytool');
    const args = call.args;
    expect(call.command).toBe('fake-keytool');
    expect(args).toContain('-genkeypair');
    expect(args[args.indexOf('-storetype') + 1]).toBe('PKCS12');
    expect(args[args.indexOf('-alias') + 1]).toBe('lanstock');
    expect(args[args.indexOf('-keystore') + 1]).toBe(keystoreFile);
    expect(args[args.indexOf('-storepass:env') + 1]).toBe('LANSTOCK_KS_PASS');
    expect(args[args.indexOf('-keypass:env') + 1]).toBe('LANSTOCK_KEY_PASS');
    expect(args).not.toContain('-storepass');
    expect(args).not.toContain('-keypass');

    const props = fs.readFileSync(propertiesFile, 'utf8');
    const storePassword = readProperty(props, 'storePassword');
    const keyPassword = readProperty(props, 'keyPassword');
    expect(storePassword).toMatch(/^[0-9a-f]{36}$/);
    expect(keyPassword).toBe(storePassword);
    expect(props).toContain('storeFile=keystore/lanstock-release.jks');
    expect(props).toContain('keyAlias=lanstock');

    expect(call.options?.env?.LANSTOCK_KS_PASS).toBe(storePassword);
    expect(call.options?.env?.LANSTOCK_KEY_PASS).toBe(storePassword);
    expect(args.join(' ')).not.toContain(storePassword);
    expect(JSON.stringify(args)).not.toContain(storePassword);
    expect(logs.join('\n')).not.toContain(storePassword);
    expect(process.env.LANSTOCK_KS_PASS).toBe(beforeKs);
    expect(process.env.LANSTOCK_KEY_PASS).toBe(beforeKey);

    expect(fs.existsSync(keystoreFile)).toBe(true);
    expect(fs.readFileSync(keystoreFile, 'utf8')).toBe('FAKE-KEYSTORE-CONTENT');
    if (process.platform !== 'win32') {
      expect(fs.statSync(propertiesFile).mode & 0o777).toBe(0o600);
    }
  });

  it('keytool 失败时异常与参数均不含口令，且不会写出 properties', async () => {
    const dir = await makeTempDir('keystore-fail');
    const androidDir = path.join(dir, 'android');
    await fsp.mkdir(androidDir, { recursive: true });
    const keystoreDir = path.join(androidDir, 'keystore');
    const propertiesFile = path.join(androidDir, 'keystore.properties');
    let capturedArgs: string[] = [];
    let capturedOptions: CommandOptions | undefined;
    const { logs, restore } = captureConsoleLog();
    let caught: Error | null = null;
    try {
      buildAndroid.ensureKeystore({
        androidDir,
        propertiesFile,
        keystoreDir,
        keytool: 'fake-keytool',
        runCommand: (command, args, options) => {
          capturedArgs = args;
          capturedOptions = options;
          throw new Error(`模拟 keytool 失败：${command} ${args.join(' ')}`);
        }
      });
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      restore();
    }

    expect(caught).not.toBeNull();
    const password = capturedOptions?.env?.LANSTOCK_KS_PASS ?? '';
    expect(password).toMatch(/^[0-9a-f]{36}$/);
    expect(capturedOptions?.env?.LANSTOCK_KEY_PASS).toBe(password);
    expect(capturedArgs).toContain('-storepass:env');
    expect(capturedArgs).toContain('-keypass:env');
    const message = caught?.message ?? '';
    const combined = `${message}\n${capturedArgs.join(' ')}\n${logs.join('\n')}`;
    expect(message).toContain('模拟 keytool 失败');
    expect(combined).not.toContain(password);
    expect(fs.existsSync(propertiesFile)).toBe(false);
  });

  it('已有有效签名配置时不重写 properties，也不调用 keytool', async () => {
    const dir = await makeTempDir('keystore-existing');
    const androidDir = path.join(dir, 'android');
    const keystoreDir = path.join(androidDir, 'keystore');
    await fsp.mkdir(keystoreDir, { recursive: true });
    const propertiesFile = path.join(androidDir, 'keystore.properties');
    const existing = [
      '# 临时目录假数据，不是真实密钥',
      'storeFile=keystore/lanstock-release.jks',
      'storePassword=fake-existing-store-password',
      'keyAlias=lanstock',
      'keyPassword=fake-existing-key-password',
      ''
    ].join('\n');
    await fsp.writeFile(propertiesFile, existing, 'utf8');
    await fsp.writeFile(path.join(keystoreDir, 'lanstock-release.jks'), 'FAKE-EXISTING-KEYSTORE', 'utf8');
    const oldTime = new Date('2020-01-02T03:04:05Z');
    await fsp.utimes(propertiesFile, oldTime, oldTime);
    const runCommand = vi.fn();
    const { logs, restore } = captureConsoleLog();
    try {
      buildAndroid.ensureKeystore({
        androidDir,
        propertiesFile,
        keystoreDir,
        keytool: 'never-called',
        runCommand
      });
    } finally {
      restore();
    }
    expect(runCommand).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
    expect(fs.readFileSync(propertiesFile, 'utf8')).toBe(existing);
    expect(fs.statSync(propertiesFile).mtimeMs).toBeLessThan(Date.now() - 10_000);
  });

  it.each([
    [
      'storeFile 指向不存在的密钥',
      'storeFile=keystore/missing.jks\nstorePassword=fake\nkeyAlias=lanstock\nkeyPassword=fake\n'
    ],
    ['缺少 storeFile 行', 'storePassword=fake\nkeyAlias=lanstock\nkeyPassword=fake\n']
  ])('已有 properties 但%s时抛错且不调用 keytool', async (_name, content) => {
    const dir = await makeTempDir('keystore-broken');
    const androidDir = path.join(dir, 'android');
    const keystoreDir = path.join(androidDir, 'keystore');
    await fsp.mkdir(keystoreDir, { recursive: true });
    const propertiesFile = path.join(androidDir, 'keystore.properties');
    await fsp.writeFile(propertiesFile, content, 'utf8');
    const runCommand = vi.fn();
    expect(() =>
      buildAndroid.ensureKeystore({
        androidDir,
        propertiesFile,
        keystoreDir,
        keytool: 'never-called',
        runCommand
      })
    ).toThrowError(/存在但密钥文件缺失/);
    expect(runCommand).not.toHaveBeenCalled();
    expect(fs.readFileSync(propertiesFile, 'utf8')).toBe(content);
  });
});

describe.skipIf(!systemKeytool)('ensureKeystore 真实 keytool 联调（仅临时目录，不触碰真实密钥）', () => {
  it(
    '首次生成成功，日志仅显示 ***，口令可通过环境变量验证且不落入口令所在参数',
    async () => {
      const keytoolPath = systemKeytool;
      if (!keytoolPath) throw new Error('keytool 不可用');
      const dir = await makeTempDir('keystore-real');
      const androidDir = path.join(dir, 'android');
      await fsp.mkdir(androidDir, { recursive: true });
      const keystoreDir = path.join(androidDir, 'keystore');
      const propertiesFile = path.join(androidDir, 'keystore.properties');
      const keystoreFile = path.join(keystoreDir, 'lanstock-release.jks');
      const beforeKs = process.env.LANSTOCK_KS_PASS;
      const beforeKey = process.env.LANSTOCK_KEY_PASS;
      const { logs, restore } = captureConsoleLog();
      try {
        buildAndroid.ensureKeystore({
          androidDir,
          propertiesFile,
          keystoreDir,
          keytool: keytoolPath
        });
      } finally {
        restore();
      }

      expect(fs.existsSync(keystoreFile)).toBe(true);
      expect(fs.statSync(keystoreFile).size).toBeGreaterThan(100);
      const props = fs.readFileSync(propertiesFile, 'utf8');
      const password = readProperty(props, 'storePassword');
      const keyPassword = readProperty(props, 'keyPassword');
      expect(password).toMatch(/^[0-9a-f]{36}$/);
      expect(keyPassword).toBe(password);

      const logged = logs.join('\n');
      expect(logged).toContain('-storepass:env ***');
      expect(logged).toContain('-keypass:env ***');
      expect(logged).not.toContain(password);
      expect(logged).not.toContain('LANSTOCK_KS_PASS');
      expect(logged).not.toContain('LANSTOCK_KEY_PASS');
      expect(process.env.LANSTOCK_KS_PASS).toBe(beforeKs);
      expect(process.env.LANSTOCK_KEY_PASS).toBe(beforeKey);

      const verify = spawnSync(
        keytoolPath,
        ['-list', '-keystore', keystoreFile, '-storepass:env', 'LANSTOCK_TEST_STORE_PASS'],
        { env: { ...process.env, LANSTOCK_TEST_STORE_PASS: password }, encoding: 'utf8' }
      );
      expect(verify.status).toBe(0);
      const verifyOutput = `${verify.stdout ?? ''}\n${verify.stderr ?? ''}`;
      expect(verifyOutput).not.toContain(password);
      if (process.platform !== 'win32') {
        expect(fs.statSync(propertiesFile).mode & 0o777).toBe(0o600);
      }
    },
    30_000
  );
});

describe('E2E 跨端联调脚本的隔离保护（不调用 adb）', () => {
  it('联调包名固定为 cn.lanstock.app.e2e，且与正式包 cn.lanstock.app 不同', () => {
    expect(e2e.E2E_PACKAGE).toBe('cn.lanstock.app.e2e');
    expect(e2e.RELEASE_PACKAGE).toBe('cn.lanstock.app');
    expect(e2e.E2E_PACKAGE).not.toBe(e2e.RELEASE_PACKAGE);
  });

  describe('assertE2eApkPackage：安装前包名校验', () => {
    it('联调包名通过且不告警', () => {
      const warn = vi.fn();
      expect(e2e.assertE2eApkPackage('cn.lanstock.app.e2e', warn)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['cn.lanstock.app', 'com.example.lanstock', 'cn.lanstock.app.e2e.debug', ''])(
      '拒绝非联调包名 %j，提示重新构建且不告警跳过',
      (packageName) => {
        const warn = vi.fn();
        let caught: Error | null = null;
        try {
          e2e.assertE2eApkPackage(packageName, warn);
        } catch (error) {
          caught = error instanceof Error ? error : new Error(String(error));
        }
        expect(caught).not.toBeNull();
        const message = caught?.message ?? '';
        expect(message).toContain('cn.lanstock.app.e2e');
        expect(message).toContain('build:android:e2e');
        if (packageName) expect(message).toContain(packageName);
        expect(warn).not.toHaveBeenCalled();
      }
    );

    it('aapt2 不可用返回 null 时只告警，不误报包名错误', () => {
      const warn = vi.fn();
      expect(e2e.assertE2eApkPackage(null, warn)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      const warning = String(warn.mock.calls[0]?.[0] ?? '');
      expect(warning).toContain('aapt2');
      expect(warning).toContain('安装后');
    });
  });

  describe('assertE2eDeviceTarget：默认仅允许模拟器', () => {
    it.each([
      { name: 'ro.kernel.qemu=1', qemu: '1', bootQemu: '' },
      { name: 'ro.boot.qemu=1', qemu: '', bootQemu: '1' },
      { name: '两个属性均为 1', qemu: '1', bootQemu: '1' }
    ])('模拟器目标通过：$name', ({ qemu, bootQemu }) => {
      expect(e2e.assertE2eDeviceTarget(qemu, bootQemu, {})).toBe(true);
    });

    it('物理机默认拒绝，错误信息说明目标属性、包隔离与显式开关', () => {
      let caught: Error | null = null;
      try {
        e2e.assertE2eDeviceTarget('0', '0', {});
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }
      expect(caught).not.toBeNull();
      const message = caught?.message ?? '';
      expect(message).toContain('不是 Android 模拟器');
      expect(message).toContain('ro.kernel.qemu=0');
      expect(message).toContain('ro.boot.qemu=0');
      expect(message).toContain('LANSTOCK_E2E_ALLOW_PHYSICAL=1');
      expect(message).toContain('cn.lanstock.app.e2e');
      expect(message).toContain('cn.lanstock.app');
      expect(e2e.assertE2eDeviceTarget('0', '0', { LANSTOCK_E2E_ALLOW_PHYSICAL: '1' })).toBe(false);
    });

    it.each(['', '0', 'true', 'TRUE', 'yes', ' 1', '1 '])(
      '仅精确的 LANSTOCK_E2E_ALLOW_PHYSICAL=1 才允许真机（%j）',
      (value) => {
        expect(() =>
          e2e.assertE2eDeviceTarget('0', '0', { LANSTOCK_E2E_ALLOW_PHYSICAL: value })
        ).toThrowError(/不是 Android 模拟器/);
      }
    );

    it('未传 env 时读取 process.env，且不修改该环境变量', () => {
      const previous = process.env.LANSTOCK_E2E_ALLOW_PHYSICAL;
      try {
        delete process.env.LANSTOCK_E2E_ALLOW_PHYSICAL;
        expect(() => e2e.assertE2eDeviceTarget('0', '0')).toThrowError(/不是 Android 模拟器/);
        process.env.LANSTOCK_E2E_ALLOW_PHYSICAL = '1';
        expect(e2e.assertE2eDeviceTarget('0', '0')).toBe(false);
        expect(process.env.LANSTOCK_E2E_ALLOW_PHYSICAL).toBe('1');
      } finally {
        if (previous === undefined) delete process.env.LANSTOCK_E2E_ALLOW_PHYSICAL;
        else process.env.LANSTOCK_E2E_ALLOW_PHYSICAL = previous;
      }
    });
  });

  describe('pmClearArgs / assertE2ePackage：pm clear 只针对联调包', () => {
    it('联调包生成唯一的 pm clear 参数', () => {
      expect(e2e.pmClearArgs('cn.lanstock.app.e2e')).toEqual([
        'shell',
        'pm',
        'clear',
        'cn.lanstock.app.e2e'
      ]);
      expect(e2e.assertE2ePackage('cn.lanstock.app.e2e')).toBe('cn.lanstock.app.e2e');
    });

    it.each([
      'cn.lanstock.app',
      '',
      'cn.lanstock.app.e2e ',
      'CN.LANSTOCK.APP.E2E',
      'cn.lanstock.app.e2e.debug',
      'cn.lanstock.app.e2e; rm -rf /'
    ])('拒绝清理非联调包 %j（包括正式包）', (packageName) => {
      let caught: Error | null = null;
      try {
        e2e.pmClearArgs(packageName);
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }
      expect(caught).not.toBeNull();
      const message = caught?.message ?? '';
      expect(message).toContain('cn.lanstock.app.e2e');
      expect(message).toContain('cn.lanstock.app');
    });
  });

  it('主流程接线：使用受保护的校验与清理入口，且导入脚本不会自动执行 main', () => {
    const source = fs.readFileSync(new URL('../../scripts/e2e-cross-device.mjs', import.meta.url), 'utf8');
    expect(source).toContain('adb(pmClearArgs(E2E_PACKAGE))');
    expect(source).toContain('assertE2eApkPackage(readApkPackageName(E2E_APK))');
    expect(source).toContain('assertE2eDeviceTarget(qemu, bootQemu, process.env)');
    expect(source).toContain('if (isMainModule()) await main();');
    expect(source).not.toContain("'pm', 'clear', RELEASE_PACKAGE");
    expect(source).not.toContain('"pm", "clear", RELEASE_PACKAGE');
  });
});
