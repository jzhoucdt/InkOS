import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const FORBIDDEN_ENTRY_SOURCES = [
  'pdfjs-dist',
  'pdf-lib',
  'node_modules/pako',
  'node_modules/mammoth',
  'node_modules/jszip',
  '@tauri-apps/api/window',
  '@tauri-apps/api/event',
];

const FORBIDDEN_INEFFECTIVE_IMPORTS = [
  'src/pdf/pdfLoader.ts',
  'src/export/exportEngine.ts',
  'src/export/backupFormat.ts',
  'src/export/pdfExport.ts',
  'node_modules/pdf-lib',
  'node_modules/pako',
  'src/engine/docxConverter.ts',
  'node_modules/@tauri-apps/api/window',
  'node_modules/@tauri-apps/api/event',
];

const skipBuild = process.argv.includes('--no-build');
let buildOutput = '';

if (!skipBuild) {
  const result = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['vite', 'build', '--sourcemap'],
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
  );
  buildOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.status !== 0) {
    console.error(buildOutput);
    process.exit(result.status ?? 1);
  }
}

const failures = [];

if (buildOutput) {
  const warningSubjects = buildOutput
    .split(/\r?\n/)
    .map((line) => /^\[INEFFECTIVE_DYNAMIC_IMPORT\]\s+(\S+)/.exec(line)?.[1])
    .filter(Boolean);
  for (const target of FORBIDDEN_INEFFECTIVE_IMPORTS) {
    const matched = warningSubjects.filter((subject) => subject.includes(target));
    if (matched.length > 0) {
      failures.push(`Ineffective dynamic import warning for ${target}: ${matched.join(', ')}`);
    }
  }
}

const assetsDir = join(process.cwd(), 'dist', 'assets');
const mapFile = readdirSync(assetsDir).find((name) => /^index-.*\.js\.map$/.test(name));
if (!mapFile) {
  console.error('Could not find dist/assets/index-*.js.map. Run vite build --sourcemap first.');
  process.exit(1);
}

const sourcemap = JSON.parse(readFileSync(join(assetsDir, mapFile), 'utf8'));
const sources = Array.isArray(sourcemap.sources) ? sourcemap.sources : [];

for (const forbidden of FORBIDDEN_ENTRY_SOURCES) {
  const leaked = sources.filter((src) => typeof src === 'string' && src.includes(forbidden));
  if (leaked.length > 0) {
    failures.push(`Entry chunk (${mapFile}) leaked ${leaked.length} source(s) matching "${forbidden}" (first: ${leaked[0]})`);
  }
}

if (failures.length > 0) {
  console.error('Entry bundle regression check FAILED:\n- ' + failures.join('\n- '));
  process.exit(1);
}

console.log(`Entry bundle regression check PASSED (${mapFile}: ${sources.length} sources, 0 forbidden libraries).`);
