/**
 * Icon regeneration guard for 素幅 · Folven Canvas (Direction K · canvas-b).
 *
 * Production icons in `src-tauri/icons/` and `public/` are rasterized directly
 * from the master Folven Direction K SVG kit (tiered by pixel size):
 *   - 48 / 64 / 128 / 192 / 256 / 512 px -> svg/01-desktop-squircle/light/canvas-b.svg
 *   - 24 / 32 px                         -> svg/02-windows-taskbar-24px/light/canvas-b.svg
 *   - 16 px                              -> svg/03-favicon-16px/light/canvas-b.svg
 *   - Web dark favicon                   -> svg/03-favicon-16px/dark/canvas-b.svg
 *   - In-app brand marks (auto theme)    -> svg/06-symbol-only/{light,dark}/{canvas-b,folven,day}.svg
 *
 * This script intentionally refuses to overwrite production assets with the
 * retired procedural placeholder square.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const requiredAssets = [
  'src-tauri/icons/icon.ico',
  'src-tauri/icons/icon.png',
  'src-tauri/icons/128x128.png',
  'src-tauri/icons/128x128@2x.png',
  'src-tauri/icons/32x32.png',
  'public/favicon.ico',
  'public/favicon.png',
  'public/favicon.svg',
  'public/favicon-dark.svg',
  'public/icons/folven-canvas-192.png',
  'public/icons/folven-canvas-512.png',
  'public/icons/folven-canvas-symbol-light.svg',
  'public/icons/folven-canvas-symbol-dark.svg',
  'public/icons/folven-mark-symbol-light.svg',
  'public/icons/folven-mark-symbol-dark.svg',
  'public/icons/folven-day-symbol-light.svg',
  'public/icons/folven-day-symbol-dark.svg',
];

const missing = requiredAssets.filter((rel) => !existsSync(resolve(process.cwd(), rel)));
if (missing.length > 0) {
  console.error('Missing Direction K icon assets:\n' + missing.map((m) => `  - ${m}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`All ${requiredAssets.length} Direction K icon assets are present.`);
}
