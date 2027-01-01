import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const yazl = require('yazl') as { ZipFile: new () => any };

// @ts-expect-error -- scripts/*.mjs 构建脚本没有类型声明文件
import * as buildAndroidModule from '../../scripts/build-android.mjs';

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanstock-android-e2e-cleanup-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  while (roots.length) await fsp.rm(roots.pop()!, { recursive: true, force: true });
});

describe('Android 联调构建产物清理与正式构建残留守卫', () => {
  it('清理联调生成的 Web 资源、Capacitor 资源与 Gradle 产物，保留联调 APK 和源码', async () => {
    const root = await tempRoot();
    const write = async (relative: string, content = 'x') => {
      const target = path.join(root, relative);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, content);
    };
    await write('dist-android/assets/index.js', buildAndroidModule.E2E_GIT_BASE_URL);
    await write('android/app/src/main/assets/public/index.html', buildAndroidModule.E2E_GIT_BASE_URL);
    await write('android/app/src/main/assets/capacitor.config.json', '{}');
    await write('android/app/build/outputs/apk/release/app-release.apk', 'e2e-apk');
    await write('build/android-e2e/lanstock-e2e-debug.apk', 'final-e2e-copy');
    await write('android/app/src/main/java/cn/lanstock/app/MainActivity.java', 'source');
    await write('capacitor.config.json', '{"appId":"cn.lanstock.app"}');

    await buildAndroidModule.cleanupE2eGeneratedArtifacts(root);
    expect(fs.existsSync(path.join(root, 'dist-android'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'android/app/src/main/assets'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'android/app/build'))).toBe(false);
    expect(await fsp.readFile(path.join(root, 'build/android-e2e/lanstock-e2e-debug.apk'), 'utf8')).toBe(
      'final-e2e-copy'
    );
    expect(await fsp.readFile(path.join(root, 'capacitor.config.json'), 'utf8')).toContain('cn.lanstock.app');
    expect(await fsp.readFile(path.join(root, 'android/app/src/main/java/cn/lanstock/app/MainActivity.java'), 'utf8')).toBe(
      'source'
    );
  });

  it('正式构建前检测 dist-android 与 Android assets 中的联调地址残留', async () => {
    const root = await tempRoot();
    expect(await buildAndroidModule.findE2eWebResiduals(root)).toEqual([]);
    await fsp.mkdir(path.join(root, 'dist-android'), { recursive: true });
    await fsp.writeFile(path.join(root, 'dist-android/app.js'), 'const base = "https://api.example.com";');
    expect(await buildAndroidModule.findE2eWebResiduals(root)).toEqual([]);

    await fsp.writeFile(
      path.join(root, 'dist-android/app.js'),
      `const base = "${buildAndroidModule.E2E_GIT_BASE_URL}";`
    );
    expect(await buildAndroidModule.findE2eWebResiduals(root)).toEqual(['dist-android']);

    const assetsDir = path.join(root, 'android/app/src/main/assets/public/assets');
    await fsp.mkdir(assetsDir, { recursive: true });
    await fsp.writeFile(path.join(assetsDir, 'index.js'), `fetch("${buildAndroidModule.E2E_GIT_BASE_URL}")`);
    expect(await buildAndroidModule.findE2eWebResiduals(root)).toEqual([
      'dist-android',
      'android/app/src/main/assets'
    ]);
  });

  it('联调启动流程注册信号清理与 finally 清理；正式流程在打包前拒绝残留', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../scripts/build-android.mjs'), 'utf8');
    expect(source).toContain("process.on('SIGINT', onSigint)");
    expect(source).toContain("process.on('SIGTERM', onSigterm)");
    expect(source).toContain('cleanupE2eGeneratedArtifacts()');
    expect(source).toContain('findE2eWebResiduals()');
    expect(source).toContain('检测到联调测试 Web 残留');
    expect(source).toContain('e2eCleanupPromise');
    expect(source).toContain('apkContainsE2eMarker');
    expect(source).toContain('if (!isE2e && skipWeb)');
    expect(source.indexOf('if (!isE2e && skipWeb)')).toBeLessThan(source.indexOf("[CAP_CLI, 'sync', 'android']"));
  });

  it('APK 内嵌 Web 资源检测不依赖 aapt2：含联调地址返回 true，正式内容返回 false', async () => {
    const root = await tempRoot();
    const createZip = async (name: string, files: Record<string, string>) => {
      const target = path.join(root, name);
      const zip = new yazl.ZipFile();
      for (const [entry, content] of Object.entries(files)) zip.addBuffer(Buffer.from(content), entry);
      zip.end();
      await new Promise<void>((resolve, reject) => {
        zip.outputStream
          .pipe(fs.createWriteStream(target))
          .on('close', () => resolve())
          .on('error', reject);
      });
      return target;
    };
    const e2eApk = await createZip('e2e.apk', {
      'assets/public/index.html': '<html></html>',
      'assets/public/assets/main.js': `const api = "${buildAndroidModule.E2E_GIT_BASE_URL}";`
    });
    const releaseApk = await createZip('release.apk', {
      'assets/public/assets/main.js': 'const api = "https://api.github.com";'
    });
    expect(await buildAndroidModule.apkContainsE2eMarker(e2eApk)).toBe(true);
    expect(await buildAndroidModule.apkContainsE2eMarker(releaseApk)).toBe(false);
  });
});
