/**
 * LanStock Android 独立应用构建脚本。
 *
 * 正式模式（默认）：
 *   node scripts/build-android.mjs
 *   生成 dist-android → cap sync → Gradle assembleRelease（R8 + 发布签名，applicationId cn.lanstock.app）
 *   → release/<version>/android/LanStock-<version>-android-universal.apk + 清单与索引。
 *   首次构建生成发布密钥时，随机口令仅通过环境变量交给 keytool（-storepass:env / -keypass:env），
 *   不出现在命令行参数、日志或异常信息中。
 *   `.env.android.local` 可保留 OAuth Client ID 覆盖（VITE_GITHUB_OAUTH_CLIENT_ID /
 *   VITE_GITLAB_OAUTH_CLIENT_ID）；包含联调测试覆盖键（如 VITE_GIT_API_BASE_*）时拒绝正式构建。
 *   正式构建还会把 VITE_LANSTOCK_E2E 与全部 VITE_GIT_API_BASE_* 显式置空后交给 Vite（进程环境优先于
 *   .env / .env.local / .env.android 等文件），桥接只在联调标志严格为 'true' 时才读取 Git 基址覆盖。
 *
 * 跨端联调模式（仅用于自动化测试，产物不进入 release/）：
 *   node scripts/build-android.mjs --e2e
 *   临时开启 WebView 调试、允许本地明文 HTTP（adb reverse 19555）、把 Git 上游指向本机模拟服务，
 *   并使用独立 applicationId（cn.lanstock.app.e2e，Gradle 属性 -PlanstockE2e=true），
 *   不会覆盖或清除已安装的正式版 LanStock；构建后把 APK 放到
 *   build/android-e2e/lanstock-e2e-debug.apk，并恢复所有临时修改（含原有的 .env.android.local）。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';
import { PACKAGE_VERSION, RELEASE_DIR, registerReleaseArtifact } from './lib/release.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ANDROID_DIR = path.join(ROOT, 'android');
const CAP_CONFIG = path.join(ROOT, 'capacitor.config.json');
const MANIFEST = path.join(ANDROID_DIR, 'app', 'src', 'main', 'AndroidManifest.xml');
const ENV_LOCAL = path.join(ROOT, '.env.android.local');
const CAP_CLI = path.join(ROOT, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor');
const VITE_CLI = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const PROPERTIES_FILE = path.join(ANDROID_DIR, 'keystore.properties');
const KEYSTORE_DIR = path.join(ANDROID_DIR, 'keystore');
const RELEASE_APPLICATION_ID = 'cn.lanstock.app';
const E2E_APPLICATION_ID = 'cn.lanstock.app.e2e';
const E2E_GRADLE_PROPERTY = 'lanstockE2e';
/** 正式构建的 .env.android.local 仅允许这些 OAuth 公开 Client ID 覆盖键。 */
const SAFE_LOCAL_ANDROID_ENV_KEYS = new Set(['VITE_GITHUB_OAUTH_CLIENT_ID', 'VITE_GITLAB_OAUTH_CLIENT_ID']);
/** Git API 基址覆盖键：仅 Android 联调构建（--e2e）允许生效，正式构建一律显式置空。 */
export const GIT_BASE_OVERRIDE_ENV_KEYS = [
  'VITE_GIT_API_BASE_GITHUB',
  'VITE_GIT_API_BASE_GITEE',
  'VITE_GIT_API_BASE_GITLAB'
];
/** 联调构建标志：桥接仅在严格等于 'true' 时读取 Git 基址覆盖；正式构建显式置空。 */
export const E2E_BUILD_FLAG_KEY = 'VITE_LANSTOCK_E2E';
export const E2E_GIT_BASE_URL = 'http://127.0.0.1:19555';
/** 联调构建生成的 Web/Gradle 产物：构建结束或中断后必须清除，避免被正式构建或直接 Gradle 打包复用。 */
const E2E_GENERATED_ARTIFACTS = [
  'dist-android',
  path.join('android', 'app', 'src', 'main', 'assets'),
  path.join('android', 'app', 'build')
];
const E2E_SCAN_DIRECTORIES = ['dist-android', path.join('android', 'app', 'src', 'main', 'assets')];
// keytool 支持 storepass/keypass 以及 importkeystore 的 src*/dest* 变体；
// 这些参数的值可能是明文口令、口令文件路径或环境变量名，日志中都只显示 ***。
const SECRET_FLAG_PATTERN = /^--?(?:(?:src|dest)?(?:store|key)pass)(?::(?:env|file|value))?$/i;
const SECRET_INLINE_PATTERN = /^--?(?:(?:src|dest)?(?:store|key)pass)(?::(?:env|file|value))?=/i;

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

/** 清除联调构建生成的 Web 资源、Capacitor 资源和 APK/Gradle 中间产物；不触碰工作区其它文件。 */
export async function cleanupE2eGeneratedArtifacts(root = ROOT) {
  await Promise.all(
    E2E_GENERATED_ARTIFACTS.map((relative) => fsp.rm(path.join(root, relative), { recursive: true, force: true }))
  );
}

async function directoryContainsMarker(directory, marker) {
  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (await directoryContainsMarker(target, marker)) return true;
    } else if (entry.isFile()) {
      const info = await fsp.stat(target);
      if (info.size > 32 * 1024 * 1024) continue;
      if ((await fsp.readFile(target, 'utf8')).includes(marker)) return true;
    }
  }
  return false;
}

/** 正式构建前扫描联调 Web 残留；返回包含联调地址的目录列表。 */
export async function findE2eWebResiduals(root = ROOT) {
  const found = [];
  for (const relative of E2E_SCAN_DIRECTORIES) {
    const directory = path.join(root, relative);
    if (await directoryContainsMarker(directory, E2E_GIT_BASE_URL)) {
      found.push(relative.split(path.sep).join('/'));
    }
  }
  return found;
}

/** 直接检查 APK 内的 Web 资源是否含联调地址，避免 aapt2 缺失时误登记陈旧联调 APK。 */
export async function apkContainsE2eMarker(apkPath) {
  const marker = Buffer.from(E2E_GIT_BASE_URL, 'utf8');
  return await new Promise((resolve, reject) => {
    yauzl.open(apkPath, { lazyEntries: true, autoClose: true }, (openError, zip) => {
      if (openError || !zip) {
        reject(openError ?? new Error('无法打开 APK'));
        return;
      }
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        try {
          zip.close();
        } catch {
          // ignore
        }
        if (error) reject(error);
        else resolve(value);
      };
      zip.on('error', (error) => finish(false, error));
      zip.on('end', () => finish(false));
      zip.on('entry', (entry) => {
        const isWebAsset =
          entry.fileName.startsWith('assets/public/') && /\.(?:js|html|json)$/i.test(entry.fileName);
        if (settled || !isWebAsset) {
          if (!settled) zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            finish(false, streamError ?? new Error('无法读取 APK 内 Web 资源'));
            return;
          }
          let tail = Buffer.alloc(0);
          stream.on('data', (chunk) => {
            if (settled) return;
            const combined = tail.length ? Buffer.concat([tail, chunk]) : chunk;
            if (combined.includes(marker)) {
              stream.destroy();
              finish(true);
              return;
            }
            const keep = Math.max(0, marker.length - 1);
            tail = keep > 0 ? combined.subarray(Math.max(0, combined.length - keep)) : Buffer.alloc(0);
          });
          stream.on('end', () => {
            if (!settled) zip.readEntry();
          });
          stream.on('error', (error) => finish(false, error));
        });
      });
      zip.readEntry();
    });
  });
}

const args = new Set(isMainModule() ? process.argv.slice(2) : []);
const isE2e = args.has('--e2e');
const skipWeb = args.has('--skip-web');
const skipGradle = args.has('--skip-gradle');
if (isMainModule() && (args.has('--help') || args.has('-h'))) {
  console.log('用法: node scripts/build-android.mjs [--e2e] [--skip-web] [--skip-gradle]');
  process.exit(0);
}

let activeE2eSnapshot = null;
let e2eCleanupPromise = null;
function restoreE2eConfigurationAndCleanup() {
  if (e2eCleanupPromise) return e2eCleanupPromise;
  const snapshot = activeE2eSnapshot;
  activeE2eSnapshot = null;
  e2eCleanupPromise = (async () => {
    const restores = [];
    if (snapshot) {
      restores.push(
        fsp.writeFile(CAP_CONFIG, snapshot.config, 'utf8'),
        fsp.writeFile(MANIFEST, snapshot.manifest, 'utf8'),
        snapshot.envLocal !== null
          ? fsp.writeFile(ENV_LOCAL, snapshot.envLocal, 'utf8')
          : fsp.rm(ENV_LOCAL, { force: true })
      );
    }
    restores.push(cleanupE2eGeneratedArtifacts());
    const results = await Promise.allSettled(restores);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  })();
  return e2eCleanupPromise;
}
async function handleInterruptedE2eBuild(signal) {
  try {
    await restoreE2eConfigurationAndCleanup();
  } catch (error) {
    console.error(`清理联调构建产物失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  process.exit(signal === 'SIGINT' ? 130 : 143);
}

/** 对命令行参数做兜底脱敏：任何口令型参数在打印与异常信息中都只显示 ***。 */
export function redactCommandArgs(commandArgs) {
  const redacted = [];
  let maskNext = false;
  for (const rawArg of commandArgs) {
    const arg = String(rawArg);
    if (maskNext) {
      redacted.push('***');
      maskNext = false;
      continue;
    }
    if (SECRET_FLAG_PATTERN.test(arg)) {
      redacted.push(arg);
      maskNext = true;
      continue;
    }
    if (SECRET_INLINE_PATTERN.test(arg)) {
      redacted.push(`${arg.slice(0, arg.indexOf('=') + 1)}***`);
      continue;
    }
    redacted.push(arg);
  }
  return redacted;
}

/** 执行外部命令：日志与异常信息只输出经 redactCommandArgs 脱敏后的参数。 */
export function run(command, commandArgs, options = {}) {
  const printableArgs = redactCommandArgs(commandArgs);
  console.log(`$ ${command} ${printableArgs.join(' ')}`);
  const result = spawnSync(command, commandArgs, { cwd: ROOT, stdio: 'inherit', ...options });
  if (result.error) {
    throw new Error(`命令无法启动：${command} ${printableArgs.join(' ')}（${result.error.code ?? result.error.name}）`);
  }
  if (result.status !== 0) throw new Error(`命令失败（${result.status}）：${command} ${printableArgs.join(' ')}`);
}

export function runBatOrExe(command, commandArgs, options = {}) {
  if (process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(command)) {
    const line = [command, ...commandArgs].map((part) => `"${part}"`).join(' ');
    // cmd /s /c 会剥掉最外层引号：需要额外包一层，并禁止 Node/libuv 再转义内部引号。
    run('cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      ...options,
      windowsVerbatimArguments: true
    });
  } else {
    run(command, commandArgs, options);
  }
}

function runGradle() {
  const extraArgs = isE2e ? [`-P${E2E_GRADLE_PROPERTY}=true`] : [];
  if (process.platform === 'win32') {
    run('cmd.exe', ['/d', '/s', '/c', ['gradlew.bat', 'assembleRelease', '--console=plain', ...extraArgs].join(' ')], {
      cwd: ANDROID_DIR
    });
  } else {
    run('./gradlew', ['assembleRelease', '--console=plain', ...extraArgs], { cwd: ANDROID_DIR });
  }
}

function findTool(name) {
  const executable = process.platform === 'win32' ? `${name}.bat` : name;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) return null;
  const buildTools = path.join(sdk, 'build-tools');
  if (!fs.existsSync(buildTools)) return null;
  const versions = fs.readdirSync(buildTools).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const candidate = path.join(buildTools, version, executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 读取 APK 的 applicationId（使用 build-tools 的 aapt2；找不到工具时返回 null）。 */
function readApkApplicationId(apkPath) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) return null;
  const buildTools = path.join(sdk, 'build-tools');
  if (!fs.existsSync(buildTools)) return null;
  const versions = fs.readdirSync(buildTools).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const candidate = path.join(buildTools, version, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
    if (!fs.existsSync(candidate)) continue;
    const result = spawnSync(candidate, ['dump', 'badging', apkPath], { encoding: 'utf8', timeout: 60_000 });
    if (result.status !== 0) continue;
    const match = /package: name='([^']+)'/.exec(result.stdout ?? '');
    if (match) return match[1];
  }
  return null;
}

function resolveKeytool() {
  if (process.env.JAVA_HOME) {
    const candidate = path.join(
      process.env.JAVA_HOME,
      'bin',
      process.platform === 'win32' ? 'keytool.exe' : 'keytool'
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'keytool';
}

/**
 * 校验 .env.android.local 的键是否允许用于正式构建：仅允许 OAuth Client ID 覆盖。
 * 返回的问题列表只包含键名或行号，不包含配置值，避免日志泄露。
 */
export function validateLocalAndroidEnv(text) {
  const problems = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
    if (!match) {
      problems.push(`第 ${index + 1} 行不是有效的 KEY=VALUE 配置`);
      continue;
    }
    const key = match[1];
    if (!SAFE_LOCAL_ANDROID_ENV_KEYS.has(key)) problems.push(key);
  }
  return { ok: problems.length === 0, problems };
}

export function assertSafeLocalAndroidEnv(envFile = ENV_LOCAL) {
  if (!fs.existsSync(envFile)) return;
  const { ok, problems } = validateLocalAndroidEnv(fs.readFileSync(envFile, 'utf8'));
  if (!ok) {
    throw new Error(
      `.env.android.local 仅允许正式构建的 OAuth 覆盖键（${[...SAFE_LOCAL_ANDROID_ENV_KEYS].join(' / ')}）；` +
        `检测到不允许的配置：${problems.join('、')}。联调测试上游地址等覆盖请使用 pnpm run build:android:e2e（自动临时覆盖并在结束后恢复）。`
    );
  }
}

export function ensureKeystore(options = {}) {
  const androidDir = options.androidDir ?? ANDROID_DIR;
  const propertiesFile = options.propertiesFile ?? path.join(androidDir, 'keystore.properties');
  const keystoreDir = options.keystoreDir ?? path.join(androidDir, 'keystore');
  const runCommand = options.runCommand ?? run;
  const keytool = options.keytool ?? resolveKeytool();
  if (fs.existsSync(propertiesFile)) {
    const text = fs.readFileSync(propertiesFile, 'utf8');
    const storeMatch = text.match(/^storeFile=(.+)$/m);
    if (!storeMatch || !fs.existsSync(path.join(androidDir, storeMatch[1].trim()))) {
      throw new Error('android/keystore.properties 存在但密钥文件缺失，请恢复密钥或删除该文件后重新生成。');
    }
    return;
  }
  fs.mkdirSync(keystoreDir, { recursive: true });
  const password = crypto.randomBytes(18).toString('hex');
  const keystorePath = path.join(keystoreDir, 'lanstock-release.jks');
  // 口令仅通过子进程环境变量传递：不出现在命令行参数中，因此不会进入 run() 的日志或异常。
  const env = {
    ...process.env,
    LANSTOCK_KS_PASS: password,
    LANSTOCK_KEY_PASS: password
  };
  runCommand(
    keytool,
    [
      '-genkeypair',
      '-keystore',
      keystorePath,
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
      '-storepass:env',
      'LANSTOCK_KS_PASS',
      '-keypass:env',
      'LANSTOCK_KEY_PASS',
      '-dname',
      'CN=LanStock, OU=LanStock, O=LanStock, L=Local, ST=Local, C=CN'
    ],
    { env }
  );
  fs.writeFileSync(
    propertiesFile,
    `storeFile=keystore/lanstock-release.jks\nstorePassword=${password}\nkeyAlias=lanstock\nkeyPassword=${password}\n`,
    { encoding: 'ascii', mode: 0o600 }
  );
  try {
    // Windows 的 chmod 只映射只读位，尽力而为；类 Unix 上限制为仅当前用户可读写。
    fs.chmodSync(propertiesFile, 0o600);
  } catch {
    // 忽略不支持 chmod 的平台错误。
  }
  console.log('已生成 Android 发布签名密钥：android/keystore/lanstock-release.jks（请备份，勿公开）');
}

export function assertReleaseHardening(options = {}) {
  const capConfig = options.capConfig ?? CAP_CONFIG;
  const manifestPath = options.manifest ?? MANIFEST;
  const envLocal = options.envLocal ?? ENV_LOCAL;
  const checkLocalEnv = options.checkLocalEnv ?? true;
  const config = JSON.parse(fs.readFileSync(capConfig, 'utf8'));
  if (config.android?.webContentsDebuggingEnabled === true) {
    throw new Error('capacitor.config.json 仍开启 WebView 调试，不能构建正式发布包。');
  }
  const manifest = fs.readFileSync(manifestPath, 'utf8');
  if (/android:usesCleartextTraffic="true"/.test(manifest)) {
    throw new Error('AndroidManifest.xml 仍允许明文流量（usesCleartextTraffic=true），不能构建正式发布包。');
  }
  if (checkLocalEnv) assertSafeLocalAndroidEnv(envLocal);
}

/**
 * 计算交给 Vite 的子进程环境。
 *
 * 正式构建必须把这些键显式设为空字符串（而不是删除）：Vite 的 loadEnv 中进程环境优先于
 * .env / .env.local / .env.android / .env.android.local。置空后，即使这些文件或外层进程环境里
 * 残留 VITE_GIT_API_BASE_* / VITE_LANSTOCK_E2E，Vite 静态替换进桥接的也只有空字符串，覆盖不会生效。
 * 联调构建仅开启联调标志与本地 GitHub 模拟地址，其余平台覆盖同样置空。
 */
export function buildWebEnv(baseEnv = process.env, options = {}) {
  const e2e = options.e2e === true;
  const env = { ...baseEnv };
  for (const key of GIT_BASE_OVERRIDE_ENV_KEYS) env[key] = '';
  env[E2E_BUILD_FLAG_KEY] = e2e ? 'true' : '';
  if (e2e) env.VITE_GIT_API_BASE_GITHUB = E2E_GIT_BASE_URL;
  return env;
}

/** 生成 Android Web 资源构建（Vite）的命令与环境；正式构建与联调构建只在环境上有差别。 */
export function webBuildInvocation(options = {}) {
  const e2e = options.e2e === true;
  const baseEnv = options.env ?? process.env;
  return {
    command: process.execPath,
    args: [VITE_CLI, 'build', '--mode', 'android', '--outDir', 'dist-android', '--emptyOutDir'],
    options: { env: buildWebEnv(baseEnv, { e2e }) }
  };
}

async function main() {
  if (!fs.existsSync(ANDROID_DIR)) throw new Error('缺少 android/ 工程，请先运行 pnpm exec cap add android。');
  assertReleaseHardening({ checkLocalEnv: !isE2e });
  ensureKeystore();

  const originalConfig = await fsp.readFile(CAP_CONFIG, 'utf8');
  const originalManifest = await fsp.readFile(MANIFEST, 'utf8');
  // 联调构建可能覆盖 .env.android.local；若原本存在（例如用户配置了 OAuth Client ID），结束后恢复原内容。
  const originalEnvLocal = isE2e && fs.existsSync(ENV_LOCAL) ? await fsp.readFile(ENV_LOCAL, 'utf8') : null;
  const onSigint = () => { void handleInterruptedE2eBuild('SIGINT'); };
  const onSigterm = () => { void handleInterruptedE2eBuild('SIGTERM'); };
  if (isE2e) {
    activeE2eSnapshot = { config: originalConfig, manifest: originalManifest, envLocal: originalEnvLocal };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }
  let restoreFailure;
  try {
    if (isE2e) {
      const config = JSON.parse(originalConfig);
      config.android = {
        ...(config.android || {}),
        webContentsDebuggingEnabled: true,
        loggingBehavior: 'debug'
      };
      await fsp.writeFile(CAP_CONFIG, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      if (!/android:usesCleartextTraffic="true"/.test(originalManifest)) {
        await fsp.writeFile(
          MANIFEST,
          originalManifest.replace(
            'android:label="@string/app_name"',
            'android:label="@string/app_name"\n        android:usesCleartextTraffic="true"'
          ),
          'utf8'
        );
      }
      await fsp.writeFile(ENV_LOCAL, 'VITE_GIT_API_BASE_GITHUB=http://127.0.0.1:19555\n', 'utf8');
      console.log('已应用联调测试配置（WebView 调试、明文 localhost、本地模拟 Git 上游、独立 applicationId）。');
    }

    if (!skipWeb) {
      run(process.execPath, [path.join(ROOT, 'scripts', 'generate-android-assets.mjs')]);
      const viteBuild = webBuildInvocation({ e2e: isE2e });
      run(viteBuild.command, viteBuild.args, viteBuild.options);
    }
    if (!isE2e && skipWeb) {
      if (!fs.existsSync(path.join(ROOT, 'dist-android'))) {
        throw new Error('使用 --skip-web 正式构建前缺少 dist-android，请先执行正式 Web 资源构建。');
      }
      const residuals = await findE2eWebResiduals();
      if (residuals.length > 0) {
        throw new Error(
          `检测到联调测试 Web 残留（${residuals.join('、')}），已拒绝在 --skip-web 下同步资源；请重新执行正式构建生成资源。`
        );
      }
    }
    run(process.execPath, [CAP_CLI, 'sync', 'android']);
    if (!isE2e) {
      const residuals = await findE2eWebResiduals();
      if (residuals.length > 0) {
        throw new Error(
          `检测到联调测试 Web 残留（${residuals.join('、')}），已拒绝正式构建；请重新执行正式构建生成资源。`
        );
      }
    }
    if (!skipGradle) runGradle();

    const builtApk = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
    if (!fs.existsSync(builtApk)) throw new Error(`Gradle 未生成 APK：${builtApk}`);
    if (!isE2e && (await apkContainsE2eMarker(builtApk))) {
      throw new Error('检测到 APK 内含联调测试 Web 残留，已拒绝登记为正式发布包；请重新执行正式 Gradle 构建。');
    }

    const expectedApplicationId = isE2e ? E2E_APPLICATION_ID : RELEASE_APPLICATION_ID;
    const actualApplicationId = readApkApplicationId(builtApk);
    if (actualApplicationId === null) {
      console.warn(`未找到 aapt2，跳过 APK applicationId 校验（预期 ${expectedApplicationId}）。`);
    } else if (actualApplicationId !== expectedApplicationId) {
      throw new Error(`APK applicationId 异常：预期 ${expectedApplicationId}，实际 ${actualApplicationId}`);
    } else {
      console.log(`APK applicationId 校验通过：${actualApplicationId}`);
    }

    if (isE2e) {
      const outDir = path.join(ROOT, 'build', 'android-e2e');
      await fsp.mkdir(outDir, { recursive: true });
      const target = path.join(outDir, 'lanstock-e2e-debug.apk');
      await fsp.copyFile(builtApk, target);
      console.log(`联调测试 APK 已生成：${target}（非发布版本，不要分发；applicationId=${E2E_APPLICATION_ID}）`);
    } else {
      await fsp.mkdir(path.join(RELEASE_DIR, 'android'), { recursive: true });
      const target = path.join(RELEASE_DIR, 'android', `LanStock-${PACKAGE_VERSION}-android-universal.apk`);
      await fsp.copyFile(builtApk, target);
      const info = await registerReleaseArtifact(target, {
        platform: 'android',
        arch: 'universal',
        kind: 'signed-release-apk',
        runtime: 'Capacitor 9.2.1 / Android WebView'
      });
      console.log(`✓ release/${PACKAGE_VERSION}/${info.relativeFile} (${(info.size / 1024 / 1024).toFixed(1)} MB) sha256=${info.sha256.slice(0, 16)}…`);

      const apksigner = findTool('apksigner');
      if (apksigner) {
        const apksignerJar = path.join(path.dirname(apksigner), 'lib', 'apksigner.jar');
        if (fs.existsSync(apksignerJar)) {
          const java =
            process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))
              ? path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
              : 'java';
          run(java, ['-jar', apksignerJar, 'verify', '--verbose', '--print-certs', target]);
        } else {
          runBatOrExe(apksigner, ['verify', '--verbose', '--print-certs', target]);
        }
      } else {
        console.warn('未找到 apksigner（需设置 ANDROID_HOME），跳过签名校验。');
      }
    }
  } finally {
    if (isE2e) {
      try {
        await restoreE2eConfigurationAndCleanup();
      } catch (error) {
        restoreFailure = error;
      }
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    } else {
      const results = await Promise.allSettled([
        fsp.writeFile(CAP_CONFIG, originalConfig, 'utf8'),
        fsp.writeFile(MANIFEST, originalManifest, 'utf8')
      ]);
      // 原文件恢复失败先记录，在 finally 之外抛出，避免覆盖 try 中的原始构建错误。
      restoreFailure = results.find((result) => result.status === 'rejected') ?? null;
    }
  }
  if (restoreFailure) {
    throw restoreFailure instanceof Error ? restoreFailure : restoreFailure.reason ?? restoreFailure;
  }
  console.log(isE2e ? 'Android 联调测试包构建完成。' : 'Android 正式发布包构建完成。');
}

if (isMainModule()) await main();
