/**
 * 发布产物自动校验（版本目录 release/<version>/）：
 * - manifest.json 中每个产物的 SHA-256 与文件大小；
 * - Windows ZIP：PE 架构（x64=0x8664 / arm64=0xAA64）与关键文件；
 * - Linux tar.gz：ELF 架构（x64=62 / arm64=183 / armv7l=40）、可执行权限位与关键文件；
 * - Android APK：内嵌桥接 chunk、正式配置（不含 WebView 调试/测试地址）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { extract as tarExtract } from 'tar-stream';
import yauzl from 'yauzl';
import zlib from 'node:zlib';
import { PACKAGE_VERSION, RELEASE_DIR, RELEASE_ROOT } from './lib/release.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(await fsp.readFile(path.join(RELEASE_DIR, 'manifest.json'), 'utf8'));

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (data) => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function zipEntries(file, wanted, maxBytes = () => 4096) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (error, zip) => {
      if (error || !zip) {
        reject(error ?? new Error('无法打开 ZIP'));
        return;
      }
      const names = new Set();
      const buffers = new Map();
      zip.on('error', reject);
      zip.on('end', () => resolve({ names, buffers }));
      zip.on('entry', (entry) => {
        names.add(entry.fileName);
        if (!wanted(entry.fileName)) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            reject(streamError ?? new Error('无法读取 ZIP 条目'));
            return;
          }
          const chunks = [];
          const limit = maxBytes(entry.fileName);
          let total = 0;
          let done = false;
          stream.on('data', (chunk) => {
            if (done) return;
            chunks.push(chunk);
            total += chunk.length;
            if (total >= limit) {
              done = true;
              buffers.set(entry.fileName, Buffer.concat(chunks).subarray(0, limit));
              stream.destroy();
              zip.readEntry();
            }
          });
          stream.on('end', () => {
            if (done) return;
            done = true;
            buffers.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
          stream.on('error', (readError) => {
            if (readError.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
            reject(readError);
          });
        });
      });
      zip.readEntry();
    });
  });
}

function inspectTarGz(file) {
  return new Promise((resolve, reject) => {
    const extract = tarExtract();
    const probe = {};
    let pending = 0;
    let finishedReading = false;
    const maybeDone = () => {
      if (finishedReading && pending === 0) resolve(probe);
    };
    extract.on('entry', (header, stream, next) => {
      pending++;
      const name = header.name;
      if (name.endsWith('/LanStock')) probe.main = { mode: header.mode };
      if (name.endsWith('/chrome-sandbox')) probe.sandboxMode = header.mode;
      if (name.endsWith('/install-desktop.sh')) probe.installMode = header.mode;
      if (name.endsWith('/README-LINUX.txt')) probe.hasReadme = true;
      if (name.endsWith('/icon.png')) probe.hasIcon = true;
      if (name.endsWith('/resources/app/dist/index.html')) probe.hasIndex = true;
      if (name.endsWith('/resources/app/main.cjs')) probe.hasMain = true;
      if (name.endsWith('/LanStock')) {
        const chunks = [];
        let total = 0;
        stream.on('data', (chunk) => {
          if (total < 64) chunks.push(chunk);
          total += chunk.length;
        });
        stream.on('end', () => {
          probe.elfMagic = Buffer.concat(chunks).subarray(0, 4).toString('hex');
          probe.elfMachine = Buffer.concat(chunks).readUInt16LE(18);
          pending--;
          next();
          maybeDone();
        });
        stream.on('error', reject);
        stream.resume();
      } else {
        stream.on('end', () => {
          pending--;
          next();
          maybeDone();
        });
        stream.on('error', reject);
        stream.resume();
      }
    });
    extract.on('finish', () => {
      finishedReading = true;
      maybeDone();
    });
    extract.on('error', reject);
    const gunzip = zlib.createGunzip();
    gunzip.on('error', reject);
    fs.createReadStream(file).pipe(gunzip).pipe(extract);
  });
}

const expected = {
  'win32-x64': { pe: 0x8664 },
  'win32-arm64': { pe: 0xaa64 },
  'linux-x64': { elf: 62 },
  'linux-arm64': { elf: 183 },
  'linux-armv7l': { elf: 40 }
};

let failed = false;
const report = [];
const metadataIssues = [];
if (manifest.version !== PACKAGE_VERSION || manifest.product !== 'LanStock') {
  metadataIssues.push(`manifest 的 product/version 异常：${manifest.product}/${manifest.version}`);
}
for (const relativePath of ['README.md', 'LATEST']) {
  if (!fs.existsSync(path.join(RELEASE_ROOT, relativePath))) metadataIssues.push(`缺少发布索引文件：release/${relativePath}`);
}
for (const relativePath of ['README.md', 'SHA256SUMS.txt', 'manifest.json']) {
  if (!fs.existsSync(path.join(RELEASE_DIR, relativePath))) metadataIssues.push(`缺少版本元数据：${relativePath}`);
}
try {
  const latest = fs.readFileSync(path.join(RELEASE_ROOT, 'LATEST'), 'utf8').trim();
  if (latest !== PACKAGE_VERSION) metadataIssues.push(`LATEST 内容为 ${latest}，应为 ${PACKAGE_VERSION}`);
} catch {
  // 已在上方记录缺失
}
if (metadataIssues.length > 0) {
  failed = true;
  console.log(`BAD  发布索引与元数据\n    - ${metadataIssues.join('\n    - ')}`);
}
for (const artifact of manifest.artifacts) {
  const abs = path.join(RELEASE_DIR, artifact.file);
  const issues = [];
  if (!fs.existsSync(abs)) {
    issues.push('文件不存在');
  } else {
    const stat = await fsp.stat(abs);
    if (stat.size !== artifact.size) issues.push(`大小不符：${stat.size} != ${artifact.size}`);
    const hash = await sha256File(abs);
    if (hash !== artifact.sha256) issues.push(`SHA-256 不符：${hash}`);
    if (artifact.platform === 'windows') {
      const { names, buffers } = await zipEntries(abs, (name) => /\/LanStock\.exe$/.test(name) || /\/resources\/app\/(main\.cjs|dist\/index\.html|package\.json)$/.test(name) || /README-WINDOWS\.txt$/.test(name));
      const exeName = [...names].find((name) => /\/LanStock\.exe$/.test(name));
      if (!exeName) issues.push('ZIP 中缺少 LanStock.exe');
      else {
        const data = buffers.get(exeName);
        const peOffset = data.readUInt32LE(0x3c);
        const machine = data.readUInt16LE(peOffset + 4);
        if (machine !== expected[`win32-${artifact.arch}`].pe) issues.push(`PE 架构不符：0x${machine.toString(16)}`);
      }
      if (![...names].some((name) => name.endsWith('/resources/app/main.cjs'))) issues.push('缺少内嵌主进程 main.cjs');
      if (![...names].some((name) => name.endsWith('/resources/app/dist/index.html'))) issues.push('缺少界面 dist/index.html');
      if (![...names].some((name) => name.endsWith('/README-WINDOWS.txt'))) issues.push('缺少 README-WINDOWS.txt');
      report.push({ file: artifact.file, platform: artifact.platform, arch: artifact.arch, pe: exeName ? `0x${buffers.get(exeName).readUInt16LE(buffers.get(exeName).readUInt32LE(0x3c) + 4).toString(16)}` : 'missing' });
    } else if (artifact.platform === 'linux') {
      const probe = await inspectTarGz(abs);
      const wantElf = expected[`linux-${artifact.arch}`].elf;
      if (probe.elfMagic !== '7f454c46') issues.push('主程序不是 ELF 文件');
      if (probe.elfMachine !== wantElf) issues.push(`ELF 架构不符：${probe.elfMachine} != ${wantElf}`);
      if ((probe.main?.mode ?? 0) & 0o111 === 0) issues.push('主程序缺少可执行位');
      if (((probe.sandboxMode ?? 0) & 0o7777) !== 0o4755) issues.push(`chrome-sandbox 权限异常：${(probe.sandboxMode ?? 0).toString(8)}`);
      if (((probe.installMode ?? 0) & 0o111) === 0) issues.push('install-desktop.sh 缺少可执行位');
      for (const [key, label] of [['hasReadme', 'README-LINUX.txt'], ['hasIcon', 'icon.png'], ['hasIndex', 'dist/index.html'], ['hasMain', 'main.cjs']]) {
        if (!probe[key]) issues.push(`缺少 ${label}`);
      }
      report.push({ file: artifact.file, platform: artifact.platform, arch: artifact.arch, elf: probe.elfMachine, sandboxMode: (probe.sandboxMode ?? 0).toString(8), installMode: (probe.installMode ?? 0).toString(8) });
    } else if (artifact.platform === 'android') {
      const { names, buffers } = await zipEntries(
        abs,
        (name) => name === 'assets/capacitor.config.json' || /^assets\/public\/assets\/android-bridge-.*\.js$/.test(name),
        (name) => (/android-bridge-.*\.js$/.test(name) ? 2_000_000 : 200_000)
      );
      const required = ['AndroidManifest.xml', 'assets/public/index.html', 'assets/capacitor.config.json'];
      for (const name of required) if (!names.has(name)) issues.push(`APK 缺少 ${name}`);
      const bridgeEntry = [...names].find((name) => /^assets\/public\/assets\/android-bridge-.*\.js$/.test(name));
      if (!bridgeEntry) issues.push('APK 缺少 Android 原生桥接 chunk');
      else {
        const bridgeText = buffers.get(bridgeEntry)?.toString('utf8') ?? '';
        if (
          !bridgeText.includes('/api/lcsc/search') ||
          !bridgeText.includes('/api/git/file/put') ||
          !bridgeText.includes('/api/update/status')
        ) {
          issues.push('桥接 chunk 未包含完整 API 路由');
        }
        if (bridgeText.includes('127.0.0.1:19555')) issues.push('APK 仍包含联调测试地址');
      }
      const configText = buffers.get('assets/capacitor.config.json')?.toString('utf8') ?? '{}';
      try {
        const config = JSON.parse(configText);
        if (config.android?.webContentsDebuggingEnabled === true) issues.push('APK 仍开启 WebView 调试');
        if (config.appId !== 'cn.lanstock.app') issues.push('appId 异常');
      } catch {
        issues.push('capacitor.config.json 无法解析');
      }
      report.push({ file: artifact.file, platform: artifact.platform, arch: artifact.arch, bridgeChunk: bridgeEntry?.split('/').pop(), configHardened: !configText.includes('webContentsDebuggingEnabled') });
    }
  }
  if (issues.length > 0) failed = true;
  console.log(`${issues.length === 0 ? 'OK ' : 'BAD'} ${artifact.file}${issues.length ? `\n    - ${issues.join('\n    - ')}` : ''}`);
}

await fsp.mkdir(path.join(ROOT, 'test-results'), { recursive: true });
await fsp.writeFile(
  path.join(ROOT, 'test-results', 'release-verify.json'),
  JSON.stringify(
    {
      product: manifest.product,
      version: manifest.version,
      releaseDir: `release/${manifest.version}`,
      pass: !failed,
      metadataIssues,
      artifacts: report,
      manifest: manifest.artifacts.map(({ file, sha256, size }) => ({ file, sha256, size }))
    },
    null,
    2
  )
);
console.log(failed ? '\nRELEASE_VERIFY_FAIL' : `\nRELEASE_VERIFY_PASS (${manifest.artifacts.length} artifacts)`);
process.exitCode = failed ? 1 : 0;
