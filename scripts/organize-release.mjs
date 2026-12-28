/**
 * 整理当前版本发布目录：校验已登记产物的大小与 SHA-256、检查遗留文件，
 * 并重新生成版本 README、校验汇总、顶层版本索引与 LATEST。
 */
import path from 'node:path';
import { organizeRelease } from './lib/release.mjs';

try {
  const info = await organizeRelease();
  console.log(`LanStock ${info.version} 发布目录已整理并校验：`);
  console.log(`  版本目录：${path.relative(process.cwd(), info.releaseDir)}（${info.artifactCount} 个产物，${(info.totalBytes / 1024 / 1024).toFixed(2)} MiB）`);
  console.log(`  版本说明：${path.relative(process.cwd(), info.readme)}`);
  console.log(`  顶层索引：${path.relative(process.cwd(), info.rootReadme)}`);
  console.log('RELEASE_ORGANIZE_OK');
} catch (error) {
  console.error(`发布目录整理失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
