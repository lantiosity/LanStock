/**
 * 发布产物清单：为 release/ 下的二进制计算 SHA256 并写入统一 manifest 与 SHA256SUMS.txt。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '../..');
export const RELEASE_DIR = path.join(ROOT, 'release');
export const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function registerReleaseArtifact(filePath, metadata) {
  const absFile = path.resolve(filePath);
  const stat = await fsp.stat(absFile);
  const relativeFile = path.relative(RELEASE_DIR, absFile).split(path.sep).join('/');
  const sha256 = await sha256File(absFile);
  const manifestPath = path.join(RELEASE_DIR, 'manifest.json');
  let manifest = { product: 'LanStock', version: PACKAGE_VERSION, artifacts: [] };
  try {
    const existing = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    if (existing && existing.version === PACKAGE_VERSION && Array.isArray(existing.artifacts)) {
      manifest = existing;
    }
  } catch {
    // 首次生成
  }
  manifest.artifacts = manifest.artifacts.filter((artifact) => artifact.file !== relativeFile);
  manifest.artifacts.push({
    ...metadata,
    file: relativeFile,
    size: stat.size,
    sha256
  });
  manifest.artifacts.sort((a, b) => a.file.localeCompare(b.file));
  manifest.version = PACKAGE_VERSION;
  await fsp.mkdir(RELEASE_DIR, { recursive: true });
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const sums = manifest.artifacts.map((artifact) => `${artifact.sha256}  ${artifact.file}`).join('\n');
  await fsp.writeFile(path.join(RELEASE_DIR, 'SHA256SUMS.txt'), `${sums}\n`, 'utf8');
  return { relativeFile, sha256, size: stat.size };
}
