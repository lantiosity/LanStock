/**
 * 生成桌面打包资源：从现有 512px 应用图标派生多尺寸 Windows ICO 与 Linux PNG。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'public', 'icons', 'icon-512.png');
const outDir = path.join(root, 'build-resources');
await fs.mkdir(outDir, { recursive: true });

await sharp(source).resize(512, 512).png().toFile(path.join(outDir, 'icon.png'));

const sizes = [256, 128, 64, 48, 32, 24, 16];
const images = [];
for (const size of sizes) {
  images.push({ size, data: await sharp(source).resize(size, size).png().toBuffer() });
}

// Windows ICO 允许直接嵌入 PNG 数据（Vista+ 支持），每个尺寸一个目录项。
const headerSize = 6;
const entrySize = 16;
const header = Buffer.alloc(headerSize);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
let offset = headerSize + entrySize * images.length;
const entries = [];
for (const { size, data } of images) {
  const entry = Buffer.alloc(entrySize);
  entry.writeUInt8(size >= 256 ? 0 : size, 0);
  entry.writeUInt8(size >= 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(data.length, 8);
  entry.writeUInt32LE(offset, 12);
  entries.push(entry);
  offset += data.length;
}
const ico = Buffer.concat([header, ...entries, ...images.map((image) => image.data)]);
await fs.writeFile(path.join(outDir, 'icon.ico'), ico);

console.log(`desktop icon assets generated: ${outDir} (${ico.length} bytes ico, 7 sizes)`);
