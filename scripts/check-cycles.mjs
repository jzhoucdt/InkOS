#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const repoRoot = process.cwd();
const srcRoot = path.resolve(repoRoot, 'src');

function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      collectFiles(full, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

const files = collectFiles(srcRoot);
const fileSet = new Set(files);

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

const allEdges = new Map();
const runtimeEdges = new Map();

for (const file of files) {
  allEdges.set(file, []);
  runtimeEdges.set(file, []);
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveImport(file, node.moduleSpecifier.text);
      if (target) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const isTypeOnly =
          Boolean(node.importClause?.isTypeOnly) ||
          Boolean(
            node.importClause &&
              !node.importClause.name &&
              node.importClause.namedBindings &&
              ts.isNamedImports(node.importClause.namedBindings) &&
              node.importClause.namedBindings.elements.length > 0 &&
              node.importClause.namedBindings.elements.every((el) => el.isTypeOnly),
          );
        const edge = { to: target, kind: isTypeOnly ? 'type-import' : 'static-import', line };
        allEdges.get(file).push(edge);
        if (!isTypeOnly) runtimeEdges.get(file).push(edge);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveImport(file, node.moduleSpecifier.text);
      if (target) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const isTypeOnly =
          Boolean(node.isTypeOnly) ||
          Boolean(
            node.exportClause &&
              ts.isNamedExports(node.exportClause) &&
              node.exportClause.elements.length > 0 &&
              node.exportClause.elements.every((el) => el.isTypeOnly),
          );
        const edge = { to: target, kind: isTypeOnly ? 'type-export' : 'static-export', line };
        allEdges.get(file).push(edge);
        if (!isTypeOnly) runtimeEdges.get(file).push(edge);
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const target = resolveImport(file, node.arguments[0].text);
      if (target) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const edge = { to: target, kind: 'dynamic-import', line };
        allEdges.get(file).push(edge);
        runtimeEdges.get(file).push(edge);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
}

function findStronglyConnectedComponents(edgeMap) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const edge of edgeMap.get(v) ?? []) {
      const w = edge.to;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1 || (edgeMap.get(v) ?? []).some((edge) => edge.to === v)) {
        sccs.push(component.sort());
      }
    }
  }

  for (const v of edgeMap.keys()) {
    if (!indices.has(v)) strongConnect(v);
  }
  return sccs;
}

const rel = (file) => path.relative(repoRoot, file).replaceAll('\\', '/');
const runtimeSccs = findStronglyConnectedComponents(runtimeEdges);
const allSccs = findStronglyConnectedComponents(allEdges);

if (allSccs.length === 0 && runtimeSccs.length === 0) {
  console.log(`check:cycles passed — 0 circular dependencies across ${files.length} production TypeScript files in src/.`);
  process.exit(0);
}

console.error(
  `check:cycles failed — found ${runtimeSccs.length} runtime cycle(s) and ${allSccs.length} total cycle(s) (including type-only):`,
);

for (const [idx, scc] of allSccs.entries()) {
  const sccSet = new Set(scc);
  console.error(`\nCycle #${idx + 1} (${scc.length} files):`);
  for (const file of scc) {
    console.error(`  ${rel(file)}`);
    for (const edge of (allEdges.get(file) ?? []).filter((e) => sccSet.has(e.to))) {
      console.error(`    -> ${rel(edge.to)} [${edge.kind} L${edge.line}]`);
    }
  }
}

process.exit(1);
