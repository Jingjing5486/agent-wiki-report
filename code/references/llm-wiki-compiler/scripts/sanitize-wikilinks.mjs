#!/usr/bin/env node
/**
 * Deterministic wikilink repair for a wiki project.
 *
 * Usage:
 *   node scripts/sanitize-wikilinks.mjs <wikiRoot> [--apply] [--pages]
 *
 * Default scope is the pending candidate queue: every `[[target]]` that cannot
 * resolve to a live page, a declared alias, or a pending candidate is turned
 * into plain text, and an unambiguous slug-prefix link is rewritten to its real
 * page. `--pages` also sanitizes live `wiki/concepts` pages. Nothing here calls
 * a model.
 *
 * The resolver is the same one approval uses, so a sanitized body cannot fail
 * approval for a broken link that this pass could have repaired. Re-run
 * `eval --candidates` afterwards because candidate bodies (and content hashes)
 * changed.
 */
import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  createWikilinkResolver,
  sanitizeWikilinks,
} from "../dist/index.js";

const [rootArg, ...flags] = process.argv.slice(2);
if (!rootArg) {
  console.error("用法: node scripts/sanitize-wikilinks.mjs <wikiRoot> [--apply] [--pages]");
  process.exitCode = 1;
  process.exit();
}
const root = path.resolve(rootArg);
const apply = flags.includes("--apply");
const includePages = flags.includes("--pages");
const dir = path.join(root, ".llmwiki");
const reportPath = path.join(dir, "link-sanitize-report.json");

/** Sanitize one body against the shared resolver and collect its repairs. */
async function sanitizeOne(resolve, file, body) {
  const result = sanitizeWikilinks(body, resolve);
  return { file, repairs: result.repairs, body: result.body };
}

/** Write the repaired body back to a candidate JSON, preserving every field. */
async function saveCandidate(file, body) {
  const candidate = JSON.parse(await readFile(file, "utf8"));
  candidate.body = body;
  await writeFile(file, JSON.stringify(candidate, null, 2) + "\n");
}

async function main() {
  await mkdir(dir, { recursive: true });
  const resolve = await createWikilinkResolver(root);
  const report = { root, apply, pages: [], candidates: [], errors: [] };

  const candidateDir = path.join(dir, "candidates");
  if (existsSync(candidateDir)) {
    for (const name of (await readdir(candidateDir)).filter((file) => file.endsWith(".json"))) {
      const file = path.join(candidateDir, name);
      let candidate;
      try {
        candidate = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        report.errors.push({ file, error: String(error?.message ?? error).slice(0, 200) });
        continue;
      }
      if (typeof candidate.body !== "string") continue;
      const result = await sanitizeOne(resolve, file, candidate.body);
      report.candidates.push({ file, slug: candidate.slug, repairs: result.repairs });
      if (apply && result.repairs.length > 0) await saveCandidate(file, result.body);
    }
  }

  if (includePages) {
    const pageDir = path.join(root, "wiki", "concepts");
    if (existsSync(pageDir)) {
      for (const name of (await readdir(pageDir)).filter((file) => file.endsWith(".md"))) {
        const file = path.join(pageDir, name);
        const body = await readFile(file, "utf8");
        const result = await sanitizeOne(resolve, file, body);
        report.pages.push({ file, repairs: result.repairs });
        if (apply && result.repairs.length > 0) await writeFile(file, result.body);
      }
    }
  }

  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  const candidateRepairs = report.candidates.reduce((sum, item) => sum + item.repairs.length, 0);
  const pageRepairs = report.pages.reduce((sum, item) => sum + item.repairs.length, 0);
  console.log(
    "link-sanitize: candidates=%d repairs=%d pages=%d repairs=%d apply=%s report=%s",
    report.candidates.length, candidateRepairs, report.pages.length, pageRepairs, apply, reportPath,
  );
}

main().catch((error) => {
  console.error("link-sanitize failed:", String(error?.message ?? error).slice(0, 400));
  process.exitCode = 1;
});
