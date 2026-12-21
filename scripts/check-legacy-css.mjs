// Post-build guard for legacy WebViews (Chrome 99, Safari 15.4, Firefox 115):
// rejects @layer blocks, :has() selectors, and unguarded color-mix(), light-dark(), or dvh/svh/lvh declarations.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import postcss from 'postcss';

const dir = fileURLToPath(
  new URL(process.argv[2] ? 'file:///' + process.argv[2].replace(/\\/g, '/') + '/' : '../dist/assets/', import.meta.url),
);
const dynamicVhPattern = /(\d(?:\.\d+)?|\.\d+)[dsl]vh\b/i;

let failed = false;

function guardedBySupports(node, check) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'atrule' && parent.name === 'supports' && check(parent.params)) return true;
  }
  return false;
}

function hasPrecedingFallback(decl, isModern) {
  const siblings = decl.parent?.nodes ?? [];
  const before = siblings.slice(0, siblings.indexOf(decl));
  return before.some((node) => node.type === 'decl' && node.prop === decl.prop && !isModern(node.value));
}

const cssFiles = readdirSync(dir).filter((file) => file.endsWith('.css'));
if (cssFiles.length === 0) {
  console.error(`No CSS files found in ${dir}. Run "npm run build" first.`);
  process.exit(1);
}

for (const name of cssFiles) {
  const root = postcss.parse(readFileSync(join(dir, name), 'utf8'));
  let layers = 0;
  let hasSelectors = 0;
  let mixes = 0;
  let mixCovered = 0;
  let lightDarks = 0;
  let lightDarkCovered = 0;
  let dynamicVhs = 0;
  let dynamicVhCovered = 0;
  const violations = [];

  root.walkAtRules('layer', () => {
    layers++;
  });

  root.walkRules((rule) => {
    if (rule.selector.includes(':has(')) {
      hasSelectors++;
      violations.push(`:has() selector: ${rule.selector.slice(0, 100)}`);
    }
  });

  root.walkDecls((decl) => {
    const val = decl.value;
    if (val.includes('color-mix(')) {
      if (!guardedBySupports(decl, (p) => p.includes('color-mix(')) && !decl.prop.startsWith('--')) {
        mixes++;
        if (hasPrecedingFallback(decl, (v) => v.includes('color-mix('))) mixCovered++;
        else violations.push(`NO color-mix() FALLBACK ${decl.parent?.selector ?? '?'} { ${decl.prop}: ${val.slice(0, 80)} }`);
      }
    }
    if (val.includes('light-dark(')) {
      if (!guardedBySupports(decl, (p) => p.includes('light-dark('))) {
        lightDarks++;
        if (!decl.prop.startsWith('--') && hasPrecedingFallback(decl, (v) => v.includes('light-dark('))) lightDarkCovered++;
        else violations.push(`NO light-dark() FALLBACK ${decl.parent?.selector ?? '?'} { ${decl.prop}: ${val.slice(0, 80)} }`);
      }
    }
    if (dynamicVhPattern.test(val)) {
      if (!guardedBySupports(decl, (p) => dynamicVhPattern.test(p)) && !decl.prop.startsWith('--')) {
        dynamicVhs++;
        if (hasPrecedingFallback(decl, (v) => dynamicVhPattern.test(v))) dynamicVhCovered++;
        else violations.push(`NO dvh/svh/lvh FALLBACK ${decl.parent?.selector ?? '?'} { ${decl.prop}: ${val.slice(0, 80)} }`);
      }
    }
  });

  console.log(
    `${name}: @layer=${layers} :has=${hasSelectors} color-mix=${mixCovered}/${mixes} light-dark=${lightDarkCovered}/${lightDarks} dvh=${dynamicVhCovered}/${dynamicVhs}`,
  );
  for (const line of violations.slice(0, 25)) console.log('  ' + line);
  if (layers > 0 || hasSelectors > 0 || violations.length > 0) failed = true;
}

if (failed) {
  console.error('Legacy CSS guard failed.');
  process.exit(1);
}
