#!/usr/bin/env node
// Rejects a repeated it()/test() name under the same describe path in one test
// file. This invariant is different from jscpd's token-similarity scan
// (scripts/check-duplicates.mts): it catches byte-identical or near-identical
// test blocks a merge duplicated verbatim, which fall under jscpd's
// --min-lines/--min-tokens floor when the duplicated block is short.
import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
import { collectTypeScriptFilesFromRoots, runAsScript } from "./lib/ts-guard-utils.mts";

const sourceRoots = [
  "src",
  "extensions",
  "packages",
  "test",
  "ui",
  "apps",
  "scripts",
  "qa",
  "examples",
];

const SUITE_CALL_NAMES = new Set(["describe", "suite"]);
const TEST_CALL_NAMES = new Set(["it", "test"]);

type DuplicateGroup = { describePath: string; name: string; lines: number[] };

/** Walks through .only/.skip/.concurrent/... chains to the base identifier. */
function baseIdentifierText(expression: ts.Expression): string | null {
  let current: ts.Expression = expression;
  while (ts.isPropertyAccessExpression(current)) {
    current = current.expression;
  }
  if (ts.isCallExpression(current)) {
    return baseIdentifierText(current.expression);
  }
  return ts.isIdentifier(current) ? current.text : null;
}

/** True when the describe/it chain includes a templated .each(...) call. */
function usesEachModifier(expression: ts.Expression): boolean {
  let current: ts.Expression = expression;
  while (true) {
    if (ts.isPropertyAccessExpression(current)) {
      if (current.name.text === "each") {
        return true;
      }
      current = current.expression;
      continue;
    }
    if (ts.isCallExpression(current)) {
      current = current.expression;
      continue;
    }
    return false;
  }
}

/** Reads a describe/it title, skipping non-literal (template-interpolated) names. */
function literalCallTitle(node: ts.CallExpression): string | null {
  const first = node.arguments[0];
  return first && ts.isStringLiteralLike(first) ? first.text : null;
}

/** Finds it()/test() names repeated under the same describe path in one file. */
export function findDuplicateTestNames(content: string, fileName: string): DuplicateGroup[] {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const describeStack: string[] = [];
  const seen = new Map<string, DuplicateGroup>();

  function toLine(node: ts.Node) {
    return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const base = baseIdentifierText(node.expression);
      if (base && SUITE_CALL_NAMES.has(base)) {
        const title = literalCallTitle(node);
        // A parameterized `describe.each(...)` title is per-row, and a dynamic
        // (template-interpolated) title isn't literal at all; either way, push
        // an opaque per-node scope so nested literal tests still partition by
        // suite instead of flattening into the parent's describeStack.
        const scopeLabel =
          title !== null && !usesEachModifier(node.expression) ? title : `<opaque:${toLine(node)}>`;
        describeStack.push(scopeLabel);
        ts.forEachChild(node, visit);
        describeStack.pop();
        return;
      }
      if (base && TEST_CALL_NAMES.has(base)) {
        const title = literalCallTitle(node);
        if (title !== null && !usesEachModifier(node.expression)) {
          const key = JSON.stringify([...describeStack, title]);
          const line = toLine(node);
          const existing = seen.get(key);
          if (existing) {
            existing.lines.push(line);
          } else {
            seen.set(key, { describePath: describeStack.join(" > "), name: title, lines: [line] });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return [...seen.values()].filter((group) => group.lines.length > 1);
}

async function main() {
  const repoRoot = resolveRepoRoot(import.meta.url);
  const roots = sourceRoots.map((root) => path.join(repoRoot, root));
  const files = await collectTypeScriptFilesFromRoots(roots, {
    fileExtensions: [".test.ts", ".test.js", ".test.mjs"],
    includeTests: true,
  });

  const violations: string[] = [];
  for (const filePath of files.toSorted()) {
    const relPath = path.relative(repoRoot, filePath).replaceAll(path.sep, "/");
    const content = await fs.readFile(filePath, "utf8");
    for (const group of findDuplicateTestNames(content, filePath)) {
      const scope = group.describePath ? `${group.describePath} > ${group.name}` : group.name;
      violations.push(`${relPath}:${group.lines.join(",")} - "${scope}"`);
    }
  }

  if (violations.length === 0) {
    console.log("[check:duplicate-test-names] no repeated test names found");
    return;
  }

  console.error("Found a repeated it()/test() name under the same describe path in one file:");
  for (const violation of violations) {
    console.error(`  - ${violation}`);
  }
  console.error("Delete the stale duplicate, or rename one test so its name is unique.");
  process.exitCode = 1;
}

runAsScript(import.meta.url, main);
