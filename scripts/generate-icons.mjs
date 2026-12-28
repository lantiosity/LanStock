import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const publicDir = path.join(root, 'public');
const iconsDir = path.join(publicDir, 'icons');
await fs.mkdir(iconsDir, { recursive: true });

const mark = `
  <rect x="1" y="1" width="46" height="46" rx="14" fill="#E7A23C"/>
  <rect x="11.5" y="11.5" width="7.5" height="25" rx="3.75" fill="#143A31"/>
  <rect x="11.5" y="29" width="23" height="7.5" rx="3.75" fill="#143A31"/>
  <rect x="23.5" y="11.5" width="14" height="5.2" rx="2.6" fill="#143A31" opacity="0.86"/>
  <rect x="23.5" y="23" width="9" height="5.2" rx="2.6" fill="#143A31" opacity="0.56"/>
  <circle cx="39.5" cy="37.5" r="3.2" fill="#FAF6EC"/>
  <path d="M39.5 10.5v6M36.5 13.5h6" stroke="#FAF6EC" stroke-width="2" stroke-linecap="round"/>
`;

const favicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48">${mark}</svg>`;
await fs.writeFile(path.join(publicDir, 'favicon.svg'), favicon, 'utf8');

function iconSvg(scale) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1a4e41"/>
      <stop offset="0.58" stop-color="#123c32"/>
      <stop offset="1" stop-color="#0b2b24"/>
    </linearGradient>
    <radialGradient id="glow" cx="82%" cy="12%" r="68%">
      <stop offset="0" stop-color="#e7a23c" stop-opacity="0.34"/>
      <stop offset="1" stop-color="#e7a23c" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M 64 0 L 0 0 0 64" fill="none" stroke="#ffffff" stroke-opacity="0.055" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#grid)"/>
  <rect width="512" height="512" fill="url(#glow)"/>
  <circle cx="424" cy="424" r="132" fill="none" stroke="#ffffff" stroke-opacity="0.08" stroke-width="2" stroke-dasharray="8 12"/>
  <g transform="translate(256 256) scale(${scale}) translate(-24 -24)">${mark}</g>
</svg>`;
}

for (const [name, size, scale] of [
  ['icon-192.png', 192, 5.7],
  ['icon-512.png', 512, 5.7],
  ['icon-maskable-512.png', 512, 4.5],
  ['apple-touch-icon.png', 180, 5.8]
]) {
  const target = name === 'apple-touch-icon.png' ? path.join(publicDir, name) : path.join(iconsDir, name);
  await sharp(Buffer.from(iconSvg(scale))).resize(size, size).png().toFile(target);
  console.log('generated', path.relative(root, target));
}
