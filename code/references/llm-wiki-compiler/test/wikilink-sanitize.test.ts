/**
 * Deterministic wikilink sanitizer: exact/alias/pending links survive, unknown
 * links become plain text, and only an unambiguous slug prefix is rewritten.
 */
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { rm } from "node:fs/promises";
import { writeCandidate } from "../src/compiler/candidates.js";
import {
  createWikilinkResolver,
  sanitizeWikilinks,
} from "../src/compiler/wikilink-sanitize.js";
import { makeLintTempRoot, type LintTempRoot } from "./fixtures/lint-temp-root.js";

const page = `---
title: Argo CD Image Update Ownership Model
aliases:
  - Argo CD
---

# Argo CD Image Update Ownership Model
`;

describe("wikilink sanitizer", () => {
  let env: LintTempRoot;

  beforeEach(async () => {
    env = await makeLintTempRoot("wikilink-sanitize");
    await env.writeConceptPage("argo-cd-image-update-ownership-model", page);
  });

  afterEach(async () => {
    await rm(env.root, { recursive: true, force: true });
  });

  it("keeps a link that resolves through slug or alias", async () => {
    const resolve = await createWikilinkResolver(env.root);
    const body = "See [[argo-cd-image-update-ownership-model]] and [[Argo CD]].";
    const result = sanitizeWikilinks(body, resolve);
    expect(result.repairs).toEqual([]);
    expect(result.body).toBe(body);
  });

  it("rewrites an unambiguous slug prefix and keeps the visible label", async () => {
    const resolve = await createWikilinkResolver(env.root);
    const result = sanitizeWikilinks("See [[argo-cd-image|Argo CD]].", resolve);
    expect(result.repairs).toEqual([
      { target: "argo-cd-image", action: "resolved-prefix", resolved: "argo-cd-image-update-ownership-model", line: 1 },
    ]);
    expect(result.body).toBe("See [[argo-cd-image-update-ownership-model|Argo CD]].");
  });

  it("turns an unknown link into plain text, preserving its label", async () => {
    const resolve = await createWikilinkResolver(env.root);
    const result = sanitizeWikilinks("A [[MOSFET]] and a [[Horizon Mono|Mono]].", resolve);
    expect(result.repairs.map((repair) => repair.action)).toEqual(["delinked", "delinked"]);
    expect(result.body).toBe("A MOSFET and a Mono.");
  });

  it("keeps a page slug that carries uppercase characters", async () => {
    await env.writeConceptPage("中芯国际1Q26业绩表现", "---\ntitle: 中芯国际1Q26业绩表现\n---\n");
    const resolve = await createWikilinkResolver(env.root);
    const result = sanitizeWikilinks("See [[中芯国际1Q26业绩表现]].", resolve);
    expect(result.repairs).toEqual([]);
    expect(result.body).toBe("See [[中芯国际1Q26业绩表现]].");
  });

  it("de-links an ambiguous slug prefix instead of guessing", async () => {
    await env.writeConceptPage("foo-bar", "---\ntitle: Foo Bar\n---\n");
    await env.writeConceptPage("foo-baz", "---\ntitle: Foo Baz\n---\n");
    const resolve = await createWikilinkResolver(env.root);
    const result = sanitizeWikilinks("See [[foo]].", resolve);
    expect(result.repairs).toEqual([{ target: "foo", action: "delinked", line: 1 }]);
    expect(result.body).toBe("See foo.");
  });

  it("leaves inline-code brackets alone while repairing the real link", async () => {
    const resolve = await createWikilinkResolver(env.root);
    const result = sanitizeWikilinks("`[[MOSFET]]` then [[MOSFET]].", resolve);
    expect(result.body).toBe("`[[MOSFET]]` then MOSFET.");
  });

  it("does not touch wikilinks inside fenced code", async () => {
    const resolve = await createWikilinkResolver(env.root);
    const body = "```\n[[MOSFET]]\n```\n\nA [[MOSFET]].";
    const result = sanitizeWikilinks(body, resolve);
    expect(result.body).toContain("```\n[[MOSFET]]\n```");
    expect(result.body).toContain("A MOSFET.");
  });

  it("keeps a link to a pending candidate", async () => {
    await writeCandidate(env.root, {
      title: "Pending A",
      slug: "pending-a",
      summary: "",
      sources: ["ref.md"],
      body: "# Pending A",
    });
    const resolve = await createWikilinkResolver(env.root);
    const result = sanitizeWikilinks("See [[pending-a]].", resolve);
    expect(result.repairs).toEqual([]);
    expect(result.body).toBe("See [[pending-a]].");
  });
});
