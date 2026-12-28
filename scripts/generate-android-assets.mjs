/**
 * 生成 Android 品牌图标与启动屏：复用 Web/PWA 的 LanStock 图标，替换 Capacitor 模板默认资源。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(import.meta.dirname, '..');
const res = path.join(root, 'android', 'app', 'src', 'main', 'res');
const source = path.join(root, 'public', 'icons', 'icon-512.png');
const density = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const BRAND_GREEN = '#153e35';

function resized(size) {
  return sharp(source).resize(size, size).png().toBuffer();
}

async function circularPng(size) {
  const inner = await resized(size);
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#fff"/></svg>`
  );
  return sharp(inner).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
}

async function splash(width, height) {
  const iconSize = Math.round(Math.min(width, height) * 0.34);
  const icon = await sharp(source).resize(iconSize, iconSize).png().toBuffer();
  return sharp({ create: { width, height, channels: 4, background: BRAND_GREEN } })
    .composite([{ input: icon, gravity: 'center' }])
    .png()
    .toBuffer();
}

for (const [name, scale] of Object.entries(density)) {
  const dir = path.join(res, `mipmap-${name}`);
  await fsp.mkdir(dir, { recursive: true });
  const launcherSize = Math.round(48 * scale);
  const icon = await resized(launcherSize);
  await fsp.writeFile(path.join(dir, 'ic_launcher.png'), icon);
  await fsp.writeFile(path.join(dir, 'ic_launcher_round.png'), await circularPng(launcherSize));
  await fsp.writeFile(path.join(dir, 'ic_launcher_foreground.png'), await resized(Math.round(108 * scale)));

  const portDir = path.join(res, `drawable-port-${name}`);
  await fsp.mkdir(portDir, { recursive: true });
  await fsp.writeFile(
    path.join(portDir, 'splash.png'),
    await splash(Math.round(320 * scale), Math.round(480 * scale))
  );
  const landDir = path.join(res, `drawable-land-${name}`);
  await fsp.mkdir(landDir, { recursive: true });
  await fsp.writeFile(
    path.join(landDir, 'splash.png'),
    await splash(Math.round(480 * scale), Math.round(320 * scale))
  );
}

const defaultDrawable = path.join(res, 'drawable');
await fsp.mkdir(defaultDrawable, { recursive: true });
await fsp.writeFile(path.join(defaultDrawable, 'splash.png'), await splash(480, 800));

// 启动屏背景色与 Web 应用主题保持一致。
const stylesPath = path.join(res, 'values', 'styles.xml');
let styles = await fsp.readFile(stylesPath, 'utf8');
if (!styles.includes('windowSplashScreenBackground')) {
  styles = styles.replace(
    '<style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">',
    '<style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">\n        <item name="windowSplashScreenBackground">' +
      BRAND_GREEN +
      '</item>\n        <item name="windowSplashScreenAnimatedIcon">@mipmap/ic_launcher_foreground</item>'
  );
}
await fsp.writeFile(stylesPath, styles, 'utf8');

console.log('android icons and splash screens generated.');
