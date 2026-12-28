/**
 * LanStock Android 独立应用构建脚本。
 *
 * 正式模式（默认）：
 *   node scripts/build-android.mjs
 *   生成 dist-android → cap sync → Gradle assembleRelease（R8 + 发布签名）
 *   → release/<version>/android/LanStock-<version>-android-universal.apk + 清单与索引。
 *
 * 跨端联调模式（仅用于自动化测试，产物不进入 release/）：
 *   node scripts/build-android.mjs --e2e
 *   临时开启 WebView 调试、允许本地明文 HTTP（adb reverse 19555）、把 Git 上游指向本机模拟服务，
 *   构建后把 APK 放到 build/android-e2e/lanstock-e2e-debug.apk，并恢复所有临时修改。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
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

const args = new Set(process.argv.slice(2));
const isE2e = args.has('--e2e');
const skipWeb = args.has('--skip-web');
const skipGradle = args.has('--skip-gradle');
if (args.has('--help') || args.has('-h')) {
  console.log('用法: node scripts/build-android.mjs [--e2e] [--skip-web] [--skip-gradle]');
  process.exit(0);
}

function run(command, commandArgs, options = {}) {
  console.log(`$ ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, commandArgs, { cwd: ROOT, stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`命令失败（${result.status}）：${command} ${commandArgs.join(' ')}`);
}

function runBatOrExe(command, commandArgs, options = {}) {
  if (process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(command)) {
    const line = [command, ...commandArgs].map((part) => `"${part}"`).join(' ');
    run('cmd.exe', ['/d', '/s', '/c', line], options);
  } else {
    run(command, commandArgs, options);
  }
}

function runGradle() {
  if (process.platform === 'win32') {
    run('cmd.exe', ['/d', '/s', '/c', 'gradlew.bat assembleRelease --console=plain'], { cwd: ANDROID_DIR });
  } else {
    run('./gradlew', ['assembleRelease', '--console=plain'], { cwd: ANDROID_DIR });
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

function ensureKeystore() {
  if (fs.existsSync(PROPERTIES_FILE)) {
    const text = fs.readFileSync(PROPERTIES_FILE, 'utf8');
    const storeMatch = text.match(/^storeFile=(.+)$/m);
    if (!storeMatch || !fs.existsSync(path.join(ANDROID_DIR, storeMatch[1].trim()))) {
      throw new Error('android/keystore.properties 存在但密钥文件缺失，请恢复密钥或删除该文件后重新生成。');
    }
    return;
  }
  fs.mkdirSync(KEYSTORE_DIR, { recursive: true });
  const password = crypto.randomBytes(18).toString('hex');
  const keytool =
    process.platform === 'win32' && process.env.JAVA_HOME
      ? path.join(process.env.JAVA_HOME, 'bin', 'keytool.exe')
      : 'keytool';
  const keystorePath = path.join(KEYSTORE_DIR, 'lanstock-release.jks');
  run(keytool, [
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
    '-storepass',
    password,
    '-keypass',
    password,
    '-dname',
    'CN=LanStock, OU=LanStock, O=LanStock, L=Local, ST=Local, C=CN'
  ]);
  fs.writeFileSync(
    PROPERTIES_FILE,
    `storeFile=keystore/lanstock-release.jks\nstorePassword=${password}\nkeyAlias=lanstock\nkeyPassword=${password}\n`,
    'ascii'
  );
  console.log('已生成 Android 发布签名密钥：android/keystore/lanstock-release.jks（请备份，勿公开）');
}

function assertReleaseHardening() {
  const config = JSON.parse(fs.readFileSync(CAP_CONFIG, 'utf8'));
  if (config.android?.webContentsDebuggingEnabled === true) {
    throw new Error('capacitor.config.json 仍开启 WebView 调试，不能构建正式发布包。');
  }
  const manifest = fs.readFileSync(MANIFEST, 'utf8');
  if (/android:usesCleartextTraffic="true"/.test(manifest)) {
    throw new Error('AndroidManifest.xml 仍允许明文流量（usesCleartextTraffic=true），不能构建正式发布包。');
  }
  if (fs.existsSync(ENV_LOCAL)) {
    throw new Error('.env.android.local 仍存在（可能指向本地测试上游），请移除后再构建正式发布包。');
  }
}

async function main() {
  if (!fs.existsSync(ANDROID_DIR)) throw new Error('缺少 android/ 工程，请先运行 pnpm exec cap add android。');
  assertReleaseHardening();
  ensureKeystore();

  const originalConfig = await fsp.readFile(CAP_CONFIG, 'utf8');
  const originalManifest = await fsp.readFile(MANIFEST, 'utf8');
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
      await fsp.writeFile(ENV_LOCAL, 'VITE_GIT_API_BASE_GITHUB=http://127.0.0.1:19555\n', 'ascii');
      console.log('已应用联调测试配置（WebView 调试、明文 localhost、本地模拟 Git 上游）。');
    }

    if (!skipWeb) {
      run(process.execPath, [path.join(ROOT, 'scripts', 'generate-android-assets.mjs')]);
      run(process.execPath, [VITE_CLI, 'build', '--mode', 'android', '--outDir', 'dist-android', '--emptyOutDir']);
    }
    run(process.execPath, [CAP_CLI, 'sync', 'android']);
    if (!skipGradle) runGradle();

    const builtApk = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
    if (!fs.existsSync(builtApk)) throw new Error(`Gradle 未生成 APK：${builtApk}`);

    if (isE2e) {
      const outDir = path.join(ROOT, 'build', 'android-e2e');
      await fsp.mkdir(outDir, { recursive: true });
      const target = path.join(outDir, 'lanstock-e2e-debug.apk');
      await fsp.copyFile(builtApk, target);
      console.log(`联调测试 APK 已生成：${target}（非发布版本，不要分发）`);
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
    await fsp.writeFile(CAP_CONFIG, originalConfig, 'utf8');
    await fsp.writeFile(MANIFEST, originalManifest, 'utf8');
    if (isE2e) await fsp.rm(ENV_LOCAL, { force: true });
  }
  console.log(isE2e ? 'Android 联调测试包构建完成。' : 'Android 正式发布包构建完成。');
}

await main();
