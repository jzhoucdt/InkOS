#!/usr/bin/env node
/**
 * Static CI guard preventing WCAG 2.2 Failure F78 regressions:
 * rejects bare `outline: none`, `outline: 0`, `outline-none`, and `focus:outline-none`
 * unless accompanied by an explicit `focus-guard-allow: <reason>` comment or an
 * approved focus-visible replacement (`fv-focus-ring`, `focus-visible:outline`,
 * or `focus-visible:ring`).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCANNED_EXTENSIONS = new Set(['.css', '.ts', '.tsx', '.jsx']);
const CSS_OUTLINE_NONE_RE = /outline\s*:\s*(?:none|0(?:\s*px)?)(?=\s*(?:!important)?\s*[;}]|$)/i;
const TW_OUTLINE_NONE_RE = /(?:^|[\s"'`:])(?:focus:)?outline-none(?=$|[\s"'`])/i;
const ALLOWLIST_COMMENT_RE = /focus-guard-allow:\s*\S+/i;
const APPROVED_REPLACEMENT_RE = /\b(?:fv-focus-ring|focus-visible:outline|focus-visible:ring)\b/;

/**
 * Checks a single file's text for disallowed outline removals.
 * @param {string} content
 * @param {string} filePath
 * @returns {Array<{ file: string, line: number, text: string, reason: string }>}
 */
export function checkFocusRingsInText(content, filePath) {
  const violations = [];
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const prevLine = index > 0 ? lines[index - 1] : '';

    const hasCssOutlineNone = CSS_OUTLINE_NONE_RE.test(line);
    const hasTwOutlineNone = TW_OUTLINE_NONE_RE.test(line);

    if (!hasCssOutlineNone && !hasTwOutlineNone) continue;

    // Skip pure CSS/JS comment lines that are documenting the rule itself.
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }

    if (ALLOWLIST_COMMENT_RE.test(line) || ALLOWLIST_COMMENT_RE.test(prevLine)) {
      continue;
    }

    if (hasTwOutlineNone && !hasCssOutlineNone && APPROVED_REPLACEMENT_RE.test(line)) {
      continue;
    }

    violations.push({
      file: filePath,
      line: index + 1,
      text: trimmed,
      reason: hasCssOutlineNone
        ? 'Bare `outline: none` / `outline: 0` without a `focus-guard-allow: <reason>` comment.'
        : 'Bare `outline-none` / `focus:outline-none` without an approved focus-visible replacement or `focus-guard-allow: <reason>` comment.',
    });
  }

  return violations;
}

/**
 * Recursively scans a directory (or single file) for focus-ring violations.
 * Test files under `__tests__` or matching `.test.` / `.spec.` are skipped during
 * directory scans so test fixtures can exercise violation patterns safely.
 * @param {string} targetPath
 * @param {string} [rootDir]
 * @returns {Array<{ file: string, line: number, text: string, reason: string }>}
 */
export function scanDirectory(targetPath, rootDir = targetPath) {
  const violations = [];
  const stats = statSync(targetPath);

  if (stats.isFile()) {
    const content = readFileSync(targetPath, 'utf8');
    return checkFocusRingsInText(content, relative(rootDir, targetPath) || targetPath);
  }

  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const fullPath = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '__tests__') {
        continue;
      }
      violations.push(...scanDirectory(fullPath, rootDir));
    } else if (entry.isFile()) {
      if (!SCANNED_EXTENSIONS.has(extname(entry.name))) continue;
      if (/\.(?:test|spec)\.[^.]+$/i.test(entry.name)) continue;
      const content = readFileSync(fullPath, 'utf8');
      violations.push(...checkFocusRingsInText(content, relative(rootDir, fullPath)));
    }
  }

  return violations;
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const targets = process.argv.slice(2);
  const scanTargets = targets.length > 0 ? targets.map((t) => resolve(t)) : [join(repoRoot, 'src')];

  const allViolations = [];
  for (const target of scanTargets) {
    allViolations.push(...scanDirectory(target, repoRoot));
  }

  if (allViolations.length > 0) {
    console.error(`Focus ring lint failed with ${allViolations.length} violation(s):`);
    for (const v of allViolations) {
      console.error(`  ${v.file}:${v.line} — ${v.reason}`);
      console.error(`    ${v.text}`);
    }
    process.exit(1);
  }

  console.log('Focus ring lint passed: zero bare outline removals found.');
}
