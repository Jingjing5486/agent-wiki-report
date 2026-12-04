#!/usr/bin/env node
/**
 * Rewrite a fixed concept set with the live page prompt, then run the review
 * pipeline: fast eval, one uncited retry, full-suite sampling, approval, lint.
 *
 * Usage: node scripts/rewrite-candidates.mjs <sourceWiki> <targetWiki>
 *
 * The source wiki supplies the 74 page identities (published pages plus pending
 * candidates) and their sources. The target wiki is created/reused; sources are
 * copied in, pages are regenerated as review candidates, and only pages whose
 * every prose paragraph is cited survive selection.
 */
import { rewritePublicationDecision } from "./rewrite-selection.mjs";
import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  regenerateCandidates,
  buildConceptLinkTargets,
  buildConceptTargetsForInputs,
  createWikilinkResolver,
  sanitizeWikilinks,
} from "../dist/index.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const BATCH = 100;
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + "\n");

/** Run one CLI phase, returning status/stdout/stderr without echoing bodies. */
function run(root, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  return result;
}

/** Parse the YAML frontmatter of a compiled page. */
function frontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) throw new Error("page has no frontmatter");
  return yaml.load(match[1]) ?? {};
}

/** Build the fixed concept list from published pages and pending candidates. */
async function collectInputs(source) {
  const manifest = path.join(source, ".llmwiki", "rewrite-run", "inputs.json");
  if (existsSync(manifest)) {
    const inputs = await json(manifest);
    return inputs
      .filter((input) => input.title && Array.isArray(input.sources) && input.sources.length > 0)
      .map((input) => ({
        ...input,
        sources: input.sources.filter((file) => existsSync(path.join(source, "sources", file))),
      }));
  }
  const report = await json(path.join(source, ".llmwiki", "eval", "candidates-latest.json"));
  const bySlug = new Map();
  for (const ref of report.candidates) {
    const slug = ref.target.replace(/^concepts\//, "");
    const candidateFile = path.join(source, ".llmwiki", "candidates", `${ref.id}.json`);
    let meta;
    if (existsSync(candidateFile)) {
      const candidate = await json(candidateFile);
      meta = {
        title: candidate.title, summary: candidate.summary, sources: candidate.sources,
        tags: candidate.tags, confidence: candidate.confidence,
        provenanceState: candidate.provenanceState,
        contradictedBy: frontmatter(candidate.body).contradictedBy,
        evidenceRefs: frontmatter(candidate.body).evidenceRefs,
      };
    } else {
      const page = await readFile(path.join(source, "wiki", "concepts", `${slug}.md`), "utf8");
      const fm = frontmatter(page);
      meta = {
        title: fm.title, summary: fm.summary, sources: fm.sources,
        tags: fm.tags, confidence: fm.confidence,
        provenanceState: fm.provenanceState,
        contradictedBy: fm.contradictedBy,
        evidenceRefs: fm.evidenceRefs,
      };
    }
    if (!meta.title || !Array.isArray(meta.sources) || meta.sources.length === 0) continue;
    bySlug.set(slug, {
      slug, title: meta.title, summary: meta.summary ?? "",
      sources: meta.sources.filter((file) => existsSync(path.join(source, "sources", file))),
      tags: meta.tags, confidence: meta.confidence,
      provenanceState: meta.provenanceState,
      contradictedBy: meta.contradictedBy,
        evidenceRefs: meta.evidenceRefs,
    });
  }
  return [...bySlug.values()];
}

/** Group final-assessment kinds per candidate target. */
function summarize(report) {
  const rows = new Map();
  for (const a of report.assessments) {
    const slug = a.candidate.target.replace(/^concepts\//, "");
    const row = rows.get(slug) ?? { slug, cited: 0, inferred: 0, uncited: 0, broken: 0, changed: 0, paragraphs: new Set() };
    const kind = a.kind ?? (a.status === "eligible" ? "cited" : "broken");
    row[kind] = (row[kind] ?? 0) + 1;
    row.paragraphs.add(a.paragraph);
    rows.set(slug, row);
  }
  for (const row of rows.values()) row.paragraphs = row.paragraphs.size;
  return rows;
}

/** Persist a checkpoint of completed slugs so a rerun can resume. */
async function checkpoint(dir, name, state) {
  await save(path.join(dir, name), state);
}

/**
 * Deterministic pre-approval link pass: unresolved `[[...]]` become plain
 * text, unambiguous slug prefixes become real links. No model call.
 */
async function sanitizeCandidates(root, logDir) {
  const resolve = await createWikilinkResolver(root);
  const dir = path.join(root, ".llmwiki", "candidates");
  const report = [];
  for (const name of (await readdir(dir)).filter((file) => file.endsWith(".json"))) {
    const file = path.join(dir, name);
    const candidate = JSON.parse(await readFile(file, "utf8"));
    if (frontmatter(candidate.body).factConflicts?.length) continue;
    const result = sanitizeWikilinks(candidate.body, resolve);
    if (!result.repairs.length) continue;
    candidate.body = result.body;
    await save(file, candidate);
    report.push({ slug: candidate.slug, repairs: result.repairs });
  }
  await save(path.join(logDir, "link-sanitize.json"), report);
  console.log("link-repairs=%d pages=%d",
    report.reduce((sum, item) => sum + item.repairs.length, 0), report.length);
}

async function main() {
  const [sourceArg, targetArg] = process.argv.slice(2);
  if (!sourceArg || !targetArg) {
    console.error("用法: node scripts/rewrite-candidates.mjs <sourceWiki> <targetWiki>");
    process.exitCode = 1;
    return;
  }
  const source = path.resolve(sourceArg);
  const target = path.resolve(targetArg);
  const noApprove = process.argv.includes("--no-approve");
  const fullSampleArg = process.argv.find((arg) => arg.startsWith("--full-sample="));
  const fullSample = Math.max(1, Number.parseInt(fullSampleArg?.split("=")[1] ?? "20", 10) || 20);
  const stateDir = path.join(target, ".llmwiki");
  const logDir = path.join(stateDir, "rewrite-run");
  await mkdir(logDir, { recursive: true });
  await mkdir(path.join(target, "sources"), { recursive: true });
  await mkdir(path.join(target, "wiki", "concepts"), { recursive: true });

  // Sources are byte copies; the candidate sourceStates are computed from them.
  await cp(path.join(source, "sources"), path.join(target, "sources"), { recursive: true });

  const inputs = await collectInputs(source);
  await save(path.join(logDir, "inputs.json"), inputs);
  console.log("concepts=%d", inputs.length);

  const targets = await buildConceptTargetsForInputs(target, inputs);
  const linkTargets = await buildConceptLinkTargets(target, inputs);
  await save(path.join(logDir, "concept-targets.json"), targets);
  await save(path.join(logDir, "link-targets.json"), linkTargets);
  console.log("conceptTargets=%d linkTargets=%d", targets.length, linkTargets.length);

  if (process.argv.includes("--dry-run")) {
    console.log("dry-run: no page calls, no writes beyond the input manifest");
    return;
  }

  const doneFile = path.join(logDir, "generated.json");
  const done = new Set();
  const produced = new Map();
  const failures = [];
  const CONCURRENCY = 5;
  const pending = inputs.filter((input) => !done.has(input.slug));
  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    const chunk = pending.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map((input) =>
      regenerateCandidates(target, [input], { targets })));
    settled.forEach((result, j) => {
      const input = chunk[j];
      if (result.status === "fulfilled") {
        done.add(input.slug);
        produced.set(input.slug, result.value[0].id);
      } else {
        failures.push({ slug: input.slug, error: String(result.reason?.message ?? result.reason).slice(0, 300) });
      }
    });
    await checkpoint(logDir, "generated.json", [...done]);
    if (failures.length) await checkpoint(logDir, "generate-failures.json", failures);
    console.log("generated %d/%d (+%d)", done.size, inputs.length, chunk.length);
  }
  if (failures.length) console.log("generate failures=%d", failures.length);

  await sanitizeCandidates(target, logDir);

  // Fast evidence inventory.
  let evalResult = run(target, ["eval", "--candidates"]);
  if (evalResult.status !== 0) throw new Error("eval fast failed: " + evalResult.stderr.slice(-400));
  await cp(path.join(stateDir, "eval", "candidates-latest.json"), path.join(logDir, "fast-1.json"));

  // The renderer already performs at most two feedback-driven rewrites.
  // Do not start a second outer retry loop with a fresh attempt budget.
  await sanitizeCandidates(target, logDir);

  evalResult = run(target, ["eval", "--candidates"]);
  if (evalResult.status !== 0) throw new Error("eval fast (2) failed: " + evalResult.stderr.slice(-400));
  await cp(path.join(stateDir, "eval", "candidates-latest.json"), path.join(logDir, "fast-2.json"));
  const fast2 = await json(path.join(logDir, "fast-2.json"));
  const rows2 = summarize(fast2);

  // A failed judge must not be treated as a passing evaluation.
  let fullError = null;
  let fullStatus = null;
  const full = run(target, ["eval", "--candidates", "--suite", "full", "--sample", String(fullSample)]);
  fullStatus = full.status;
  const latest = path.join(stateDir, "eval", "candidates-latest.json");
  if (existsSync(latest)) await cp(latest, path.join(logDir, "full.json"));
  if (full.status !== 0) {
    fullError = (full.stderr || full.stdout).slice(-400) || `exit ${full.status}`;
  }

  const fullReport = existsSync(latest) ? await json(latest) : null;
  const judgeUnavailable = full.status !== 0 || !fullReport || fullReport.suite !== "full" || Boolean(fullReport.judgeUnavailable);
  const semanticHeld = new Set((fullReport?.assessments ?? [])
    .filter(item => item.status === "judge-error" || item.status === "unjudgeable" || (item.judgement && item.judgement.score < 2))
    .map(item => item.candidate.id));

  // Selection: every prose paragraph must be cited, and no span may be broken/changed.
  const refs = new Map(fast2.candidates.map((ref) => [ref.id, ref]));
  const approvals = [];
  const held = [];
  for (const [slug, id] of produced) {
    const ref = refs.get(id);
    if (!ref) { held.push({ slug, reason: "missing-evaluation" }); continue; }
    const candidate = await json(path.join(stateDir, "candidates", `${id}.json`));
    const reason = rewritePublicationDecision({ candidate, meta: frontmatter(candidate.body), reference: ref,
      producedId: id, row: rows2.get(slug), judgeUnavailable, semanticHeld });
    if (reason) held.push({ slug, reason });
    else approvals.push({ id: ref.id, draftContentHash: ref.contentHash });
  }
  await save(path.join(logDir, "selection.json"), { publishable: approvals.length, held });
  console.log("publishable=%d held=%d", approvals.length, held.length);

  if (noApprove) {
    const summary = {
      concepts: inputs.length,
      generated: done.size,
      generateFailures: failures,
      maxWriterAttempts: 3,
      fast2: [...rows2.values()],
      fullStatus,
      fullError,
      fullSample,
      fullReport,
      publishable: approvals.length,
      held,
      approved: 0,
      invalid: [],
      lintStatus: null,
    };
    await save(path.join(logDir, "summary.json"), summary);
    console.log("no-approve: fast=%d pages, full judged=%d, publishable=%d held=%d",
      rows2.size, fullReport?.assessments?.filter((a) => a.judgement).length ?? 0, approvals.length, held.length);
    return;
  }

  let approved = 0;
  const invalid = [];
  for (let i = 0; i < approvals.length; i += BATCH) {
    const manifest = path.join(logDir, `manifest-${i}.json`);
    await save(manifest, { schemaVersion: 1, candidates: approvals.slice(i, i + BATCH) });
    const result = run(target, ["review", "approve-batch", "--input", manifest, "--json"]);
    if (!result.stdout.trim()) throw new Error("approve-batch failed: " + result.stderr.slice(-400));
    const batch = JSON.parse(result.stdout);
    await save(path.join(logDir, `publication-${i}.json`), batch);
    for (const item of batch.results ?? []) {
      if (item.status === "approved") approved++;
      else invalid.push({ id: item.id, status: item.status, error: item.error });
    }
    if (batch.status === "failed") throw new Error("approve-batch failed; see " + logDir);
  }
  console.log("approved=%d invalid=%d", approved, invalid.length);

  const lint = run(target, ["lint"]);
  await save(path.join(logDir, "lint.json"), {
    status: lint.status, stdout: lint.stdout.slice(-20000), stderr: lint.stderr.slice(-4000),
  });

  const summary = {
    concepts: inputs.length,
    generated: done.size,
    generateFailures: failures,
    maxWriterAttempts: 3,
    fast2: [...rows2.values()],
    fullStatus,
    fullError,
    publishable: approvals.length,
    approved,
    invalid,
    held,
    lintStatus: lint.status,
  };
  await save(path.join(logDir, "summary.json"), summary);
  console.log("done: approved=%d held=%d lintExit=%d", approved, held.length, lint.status);
}

main().catch((error) => {
  console.error("rewrite failed:", String(error?.message ?? error).slice(0, 800));
  process.exitCode = 1;
});
