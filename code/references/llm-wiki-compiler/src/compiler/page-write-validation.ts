/** Deterministic prose, citation, and related-concept checks for one written page. */
import {
  extractClaimCitations,
  isMalformedCitationEntry,
  slugify,
  splitCitationMarker,
  splitProseParagraphs,
} from "../utils/markdown.js";
import { findWikilinks } from "../wiki/wikilinks.js";
import { suppliedSpan, suppliedWholeFile } from "./supplied-source.js";
import type { PageWriteIssue } from "./page-write-issues.js";

/** The concept set and target the writer was given. */
export interface PageWriteValidationOptions {
  /** Every slug offered in the prompt's concepts list. */
  allowedSlugs?: ReadonlySet<string>;
  /** The page's own slug; it must not be selected or linked. */
  targetSlug?: string;
  /** Slugs the writer selected. */
  relatedConcepts?: ReadonlyArray<{ slug: string }>;
}

/** Split at sentence punctuation outside parentheses/brackets, keeping trailing ^[...] markers. */
function sentencesOf(paragraph: string): string[] {
  const sentences: string[] = [];
  const opens = "（(【[《";
  const closes = "）)】]》";
  let depth = 0;
  let start = 0;
  for (let index = 0; index < paragraph.length; index++) {
    const char = paragraph[index];
    if (opens.includes(char)) { depth++; continue; }
    if (closes.includes(char)) { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || !"。！？；;".includes(char)) continue;
    // The prompt's examples put the citation after the punctuation:
    // `claim。^[file.md:1-2]`. Attach those markers to this sentence.
    let end = index + 1;
    for (;;) {
      let next = end;
      while (next < paragraph.length && /\s/u.test(paragraph[next])) next++;
      if (paragraph[next] !== "^" || paragraph[next + 1] !== "[") break;
      const close = paragraph.indexOf("]", next + 2);
      if (close === -1) break;
      end = close + 1;
    }
    const sentence = paragraph.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = end;
    index = end - 1;
  }
  const rest = paragraph.slice(start).trim();
  if (rest) sentences.push(rest);
  return sentences;
}

/** A table/list source note is itself the citation; it needs no trailing ^[...]. */
function isSourceNote(sentence: string): boolean {
  return /^(来源|资料来源|Source)\s*[:：]/iu.test(sentence.trim());
}

/** A short "如下：" lead-in introduces a table/list; it is not a claim. */
function isLeadInOnly(sentence: string): boolean {
  const trimmed = sentence.trim();
  return /[：:][\s\u200b]*$/u.test(trimmed) && trimmed.length <= 80 && !/[。！？]/u.test(trimmed);
}

/** A sentence needs a citation only when it carries a letter or digit. */
function needsCitation(sentence: string): boolean {
  return /[\p{L}\p{N}]/u.test(sentence);
}

/** True when any source reference in the sentence is missing, malformed, or out of bounds. */
function hasInvalidCitation(sentence: string, sources: Map<string, string>): boolean {
  const citations = extractClaimCitations(sentence);
  return citations.some((citation) =>
    splitCitationMarker(citation.raw).some(isMalformedCitationEntry)
    || citation.spans.some((span) => {
      const text = sources.get(span.file);
      if (!span.file.endsWith(".md") || text === undefined) return true;
      return span.lines ? suppliedSpan(sources, span.file, span.lines.start, span.lines.end) === undefined
        : !suppliedWholeFile(sources, span.file);
    }));
}

/**
 * Per-sentence citation check: every prose sentence with a letter/digit must
 * carry at least one usable citation. This is the contract the prompt states.
 */
export function pageCitationIssues(body: string, sources: Map<string, string>): PageWriteIssue[] {
  const paragraphs = splitProseParagraphs(body);
  if (!paragraphs.length) return [{ code: "empty-page", message: "页面没有可检查的正文，请生成有依据的正文。" }];
  const issues: PageWriteIssue[] = [];
  paragraphs.forEach((paragraph, paragraphIndex) => {
    const sentences = sentencesOf(paragraph);
    sentences.forEach((sentence, sentenceIndex) => {
      if (!needsCitation(sentence)) return;
      const citations = extractClaimCitations(sentence);
      if (!citations.length && (isSourceNote(sentence) || isLeadInOnly(sentence))) return;
      if (citations.length > 1) {
        issues.push({
          code: "multiple-markers",
          message: `第${paragraphIndex + 1}段第${sentenceIndex + 1}句有多个 ^[...]。一句话只放一个 ^[...]；多个来源写进同一个 ^[...]，多个独立事实拆成多句。`,
          actual: sentence,
        });
        return;
      }
      if (!citations.length) {
        issues.push({
          code: "uncited",
          message: `第${paragraphIndex + 1}段第${sentenceIndex + 1}句缺少引用。把该段末尾的同一个 ^[...] 复制到这一句的句末（标点后）；如果该句没有依据，删除该句。`,
          actual: sentence,
        });
        return;
      }
      if (hasInvalidCitation(sentence, sources)) {
        issues.push({
          code: "citation-invalid",
          message: `第${paragraphIndex + 1}段第${sentenceIndex + 1}句的引用来源或行号无效。请按提供的材料修正。`,
          actual: sentence,
        });
      }
    });
  });
  return issues;
}

/**
 * Related-concept check: selections must come from the offered list, not be the
 * target, and the body's `[[...]]` links must be a subset of the selection.
 */
export function pageRelatedIssues(
  body: string,
  options: PageWriteValidationOptions,
): PageWriteIssue[] {
  const issues: PageWriteIssue[] = [];
  const target = options.targetSlug ? slugify(options.targetSlug) : "";
  const allowed = new Set([...(options.allowedSlugs ?? [])].map((slug) => slugify(slug)));
  const selected = new Set<string>();

  for (const related of options.relatedConcepts ?? []) {
    const slug = slugify(related.slug);
    if (!slug) {
      issues.push({ code: "related-invalid", message: "relatedConcepts 里有空 slug。" });
      continue;
    }
    if (target && slug === target) {
      issues.push({ code: "related-self", message: `relatedConcepts 不能选择目标概念自己：${related.slug}` });
      continue;
    }
    if (!allowed.has(slug)) {
      issues.push({ code: "related-invalid", message: `relatedConcepts 不在给定 concepts 列表里：${related.slug}` });
      continue;
    }
    if (selected.has(slug)) {
      issues.push({ code: "related-duplicate", message: `relatedConcepts 重复：${related.slug}` });
      continue;
    }
    selected.add(slug);
  }

  for (const link of findWikilinks(body)) {
    const slug = slugify(link.target);
    if (target && slug === target) {
      issues.push({ code: "link-self", message: `正文不能链接目标概念自己：[[${link.target}]]`, actual: link.target });
      continue;
    }
    if (!selected.has(slug)) {
      issues.push({
        code: "link-unlisted",
        message: `正文链接 [[${link.target}]] 不在 relatedConcepts 中。只链接已选中的相关概念，其他用普通文本。`,
        actual: link.target,
      });
    }
  }
  return issues;
}

/** Every deterministic issue that blocks a page from returning successfully. */
export function pageWriteIssues(
  body: string,
  sources: Map<string, string>,
  options: PageWriteValidationOptions = {},
): PageWriteIssue[] {
  return [...pageRelatedIssues(body, options), ...pageCitationIssues(body, sources)];
}
