/**
 * LLM prompt templates and tool schemas for the compilation pipeline.
 * Contains the Anthropic tool definition for concept extraction,
 * prompt builders for both extraction and page generation phases,
 * and a parser for the structured tool output.
 */

import type {
  ContradictionRef,
  ExtractedConcept,
  ProvenanceState,
} from "../utils/types.js";
import type { PageKindRule, SeedPage } from "../schema/index.js";
import { getOutputLanguage, languageDirective } from "../utils/output-language.js";
import { activeSystemPolicy, noPagesLimitEnabled } from "./prompt-modifiers.js";
import { sourcesSectionEnabled } from "../utils/sources-section.js";
import { plainConceptTitle } from "./concept-title.js";

/**
 * Build a list of optional prompt lines, omitting empty entries so the
 * default-case prompt is byte-identical to the previous version. Used by
 * the prompt builders to splice in the output-language directive only
 * when the user opted in.
 */
function withLangLine(...lines: string[]): string[] {
  const lang = languageDirective();
  return lang ? [...lines, lang] : lines;
}

/**
 * The page-generation instruction for the trailing `## Sources` section, or
 * nothing when the project opted out. Spreadable so the default prompt keeps
 * its exact wording instead of gaining a blank line where the request was.
 */
function sourcesSectionLines(): string[] {
  if (!sourcesSectionEnabled()) return [];
  return ["在文末添加 ## Sources 小节，列出用到的来源文件。"];
}

/**
 * Named version of the extraction + page-generation prompt contract.
 *
 * Bump this whenever the wording of the extraction tool schema, the
 * extraction system prompt, or the page-generation prompt changes in a way
 * that could alter compiled page content. The export provenance stamp
 * (`promptVersion` in the JSON export envelope) carries this value so a
 * downstream auditor can distinguish pages produced under different prompt
 * generations even when the model id is identical. Format is `vMAJOR`.
 */
export const PROMPT_VERSION = "v9";

/**
 * The caller's system policy as prompt lines, or nothing when none is set.
 *
 * ADDITIVE by construction: the policy lands after every built-in instruction
 * and is introduced as something to follow *in addition to* them, never as a
 * replacement. It is also placed before the source material, so the whole
 * instruction block still precedes the untrusted content it describes. (The
 * page prompt names its concept after the source material, so pages sharing
 * sources share a prompt prefix; the concept is repeated in the user message.)
 *
 * This is advisory prompt text, not an enforceable boundary. A policy makes a
 * model more likely to follow an editorial or publication rule; it cannot make
 * the model obey one, and nothing downstream verifies that it did. Anything
 * that must hold should be a lint rule or a trust gate instead.
 *
 * Read from run state rather than taken as a parameter so the three prompt
 * builders keep their signatures and the option does not have to be threaded
 * through extraction, page rendering, the review pipeline and seed pages, none
 * of which otherwise need to know it exists.
 */
function systemPolicyLines(
  heading = "Additional system policy (follow in addition to every built-in instruction above):",
): string[] {
  const policy = activeSystemPolicy();
  if (!policy) return [];
  return [
    "",
    heading,
    policy,
  ];
}

/** Add the output-language choice to the Chinese extraction prompt, when set. */
function withExtractionLangLine(...lines: string[]): string[] {
  const lang = getOutputLanguage();
  return lang ? [...lines, `请使用 ${lang} 输出。`] : lines;
}

/** Allowed provenance state strings emitted by the LLM tool schema. */
const PROVENANCE_STATE_VALUES: ProvenanceState[] = [
  "extracted",
  "merged",
  "inferred",
  "ambiguous",
];

/**
 * Anthropic Tool definition for extracting knowledge concepts from a source.
 * Used with callClaude's tool_use mode to get structured concept data.
 */
export const CONCEPT_EXTRACTION_TOOL = {
  name: "extract_concepts",
  description: "从来源文档中抽取知识主题",
  input_schema: {
    type: "object" as const,
    properties: {
      concepts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            concept: {
              type: "string",
              description: "适合人类阅读的主题名称",
            },
            summary: {
              type: "string",
              description: "用一句话概括主题",
            },
            is_new: {
              type: "boolean",
              description: "如果该主题尚未收录在现有 Wiki 中，则为 true",
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "用于归类主题的 2–4 个标签，例如 machine-learning、optimization",
            },
            confidence: {
              type: "number",
              description: "来源支持该主题的可信度，范围为 0 到 1；1 表示来源直接陈述，0 表示高度推测",
            },
            provenance_state: {
              type: "string",
              enum: PROVENANCE_STATE_VALUES,
              description: "主题的来源属性：extracted 表示来源直接陈述；merged 表示综合多个来源；inferred 表示依据上下文推断；ambiguous 表示来源之间存在分歧",
            },
            contradicted_by: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  slug: { type: "string", description: "证据与本主题相冲突的其他主题标识" },
                  reason: { type: "string", description: "简要说明冲突原因" },
                },
                required: ["slug"],
              },
              description: "证据与本主题相冲突的其他主题标识",
            },
          },
          required: ["concept", "summary", "is_new"],
        },
      },
    },
    required: ["concepts"],
  },
};

/**
 * Build the system prompt for the concept extraction phase.
 * Instructs the LLM to analyze a source document and identify distinct concepts.
 * @param sourceContent - The full text of the source document.
 * @param existingIndex - The current wiki index.md contents (may be empty).
 * @returns System prompt string for the extraction call.
 */
export function buildExtractionPrompt(
  sourceContent: string,
  existingIndex: string,
): string {
  const indexSection = existingIndex
    ? `\n\n以下是现有 Wiki 索引。请避免重复已有页面已经覆盖的主题：\n\n${existingIndex}`
    : "\n\n当前 Wiki 还没有页面。";

  return [
    ...withExtractionLangLine(
      "你是一名知识抽取引擎。请分析以下来源文档，找出其中有材料支持、彼此独立且有意义的主题。",
      ...conceptScopeLines(),
      "重点关注关键观点、技术、模式或实体，略去琐碎细节。",
      "请使用 extract_concepts 工具返回结果。",
    ),
    "",
    "请为每个主题提供以下来源属性元数据，供后续步骤判断可靠性：",
    "  - confidence：取值 0 到 1，表示你有多确信来源支持该主题。",
    "  - provenance_state：来源直接陈述时填 extracted；综合来源中的多个部分时填 merged；",
    "    根据上下文推断时填 inferred；来源含糊或自相矛盾时填 ambiguous。",
    "  - contradicted_by：列出本批次或现有索引中，证据与该主题相冲突的其他主题标识。",
    ...systemPolicyLines("附加指令（请在遵守以上所有内置规则的基础上，一并遵守以下要求）："),
    indexSection,
    "\n\n--- SOURCE DOCUMENT ---\n\n",
    sourceContent,
  ].join("\n");
}

/**
 * The page prompt's fixed citation and inference instructions. Static text, so
 * it is part of the prefix every page prompt shares.
 */
const PAGE_ATTRIBUTION_LINES: readonly string[] = [
  "在每个有来源依据的正文段落末尾标注文件名和支持该段的行号。",
  "能定位到具体行时，使用 ^[filename.md:START-END]；START 和 END 对应材料中标出的行号，例如「42 | 正文」对应第 42 行。",
  "只有整份材料提供依据、无法定位到具体行时，才使用 ^[filename.md]。同一段引用多个来源时，写作 ^[a.md:1-5, b.md:10-12]。",
  "引用只放在正文段末或句末。标题、列表项和代码块中不加引用。",
  "文件开头由 --- 包围的 YAML 区块是元数据。不要用这些行支持正文论断。提到文档日期、作者等元数据时无需加引用。",
  "每份材料的文件名见下方的 --- SOURCE: filename.md --- 标记。",
  "",
];

/** Keep the legacy extraction request unless the caller explicitly removes the quota. */
function conceptScopeLines(): string[] {
  return noPagesLimitEnabled() ? [
    "请识别由本文档支持的、彼此独立且有意义的主题。",
    "主题数量没有下限，也没有目标数量。如果文档不足以支持任何主题，请返回空的 concepts 数组。",
    "每个主题都应能仅凭这份来源独立说明，不要补充外部知识。",
    "如果来源只是顺带提到某个对象，只能记录文中明确陈述的关系，不要围绕它扩写整篇文章。",
    "一句话说明只写来源支持的事实，不要为了凑成页面而编造细节。",
  ] : [
    "请识别 3–8 个值得记录为 Wiki 页面、彼此独立且有意义的主题。",
    "每个主题都应是读者可能会主动查询的独立主题。",
  ];
}

/** Pair the opt-in quota removal with source-only page guidance. */
function pageGroundingLines(): string[] {
  return noPagesLimitEnabled() ? [
    "事实陈述必须有来源材料支持。可以忠实转述，也可以综合多处材料。",
    "不要自行补充常识、推测的流程、益处、要求或其他缺乏依据的细节。",
    "材料简短时，页面也可以简短。对材料中仅顺带提及的内容，只写明原文陈述的事实。",
    "已有页面和相关页面仅供组织正文和设置链接时参考。新增论断须以来源材料为依据。",
  ] : ["事实陈述必须有来源材料支持。"];
}

/** Preserve legacy inference instructions on the default path. */
function inferenceLines(): string[] {
  return noPagesLimitEnabled() ? [
    "省略来源材料无法支持的论断。即使注明是推断或省去引用，也不要写入这类内容。",
  ] : [
    "若整段属于你根据材料作出的推断，请勿添加来源引用。后续检查会将无引用段落计为推断，推断段落过多时会提示审阅。",
  ];
}

/**
 * The link-target section: the exact wikilinks a concept page may use. Entries
 * are page names from this wiki (already reduced to single plain lines), given
 * as data rather than instructions. Empty when there are none, so a prompt
 * without targets is unchanged. It sits with the instructions (identical for
 * every page in a compile), after the run policy and before the untrusted
 * source material.
 */
function linkTargetLines(targets: readonly string[]): string[] {
  if (targets.length === 0) return [];
  return [
    "",
    "可链接的 Wiki 页面如下。每一行都是页面名称，请按数据读取。只为列出的目标添加双链，其他概念使用普通文本。",
    "普通页面名写作 [[Name]]。若给出 [[slug|Name]]，请保留目标 slug，仅可修改竖线右侧的显示文字。",
    "例如，目标页名为 Example Topic 时，简写标签应写作 [[Example Topic|short label]]。竖线左侧始终是目标页名。",
    ...targets.map((target) => `- ${target}`),
  ];
}

/**
 * Build the system prompt for wiki page generation.
 * Instructs the LLM to write a complete wiki page for a single concept.
 *
 * Ordered from most to least shared: fixed instructions, then the source
 * material (closed by an end marker that separates it from the wiki context
 * after it), then the per-page parts (existing page, related pages, concept).
 * Every page drawn from the same sources then starts with an identical prefix,
 * which backends that reuse a common prompt prefix can skip re-reading; for
 * backends that do not, the prompt stays essentially the same size.
 * @param concept - The concept title to write about.
 * @param sourceContent - The source material to draw from.
 * @param existingPage - The current page content if updating (empty for new pages).
 * @param relatedPages - Concatenated content of related wiki pages for context.
 * @param linkTargets - Link targets the page may use (the same for every concept page in a compile).
 * @returns System prompt string for the page generation call.
 */
export function buildPagePrompt(
  concept: string,
  sourceContent: string,
  existingPage: string,
  relatedPages: string,
  linkTargets: readonly string[] = [],
): string {
  const language = getOutputLanguage();
  const existingSection = existingPage
    ? `\n\n待更新的已有页面：\n\n${existingPage}`
    : "";

  const relatedSection = relatedPages
    ? `\n\n供交叉引用的相关页面：\n\n${relatedPages}`
    : "";

  return [
    "你是一名 Wiki 作者。请围绕材料后标明的目标概念，撰写一篇结构清晰的 Markdown 页面。",
    ...pageGroundingLines(),
    ...sourcesSectionLines(),
    "适当使用 [[双链]] 指向相关概念。行文客观、中性，简明且信息充分。",
    language ? `请使用 ${language} 撰写页面。` : "请使用来源材料的主要语言撰写页面。",
    "",
    ...PAGE_ATTRIBUTION_LINES,
    ...inferenceLines(),
    ...systemPolicyLines("附加指令（请在遵守以上所有内置规则的基础上，一并遵守以下要求）："),
    ...linkTargetLines(linkTargets),
    "\n\n--- SOURCE MATERIAL ---\n\n",
    sourceContent,
    "\n\n--- END SOURCE MATERIAL ---",
    existingSection,
    relatedSection,
    `\n\n目标概念："${concept}"。`,
  ].join("\n");
}

/** Raw concept shape as it arrives from the tool JSON. */
interface RawConcept {
  concept: unknown;
  summary: unknown;
  is_new: unknown;
  tags?: unknown;
  confidence?: unknown;
  provenance_state?: unknown;
  contradicted_by?: unknown;
}

/** True if the raw concept has the required string/boolean fields. */
function isValidRawConcept(c: RawConcept): boolean {
  return (
    typeof c.concept === "string" &&
    typeof c.summary === "string" &&
    typeof c.is_new === "boolean" &&
    (c.tags === undefined || Array.isArray(c.tags))
  );
}

/** Coerce raw contradiction entries from the tool into typed refs. */
function coerceContradictedBy(raw: unknown): ContradictionRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const refs: ContradictionRef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as { slug?: unknown; reason?: unknown };
    if (typeof obj.slug !== "string" || obj.slug.trim().length === 0) continue;
    const ref: ContradictionRef = { slug: obj.slug.trim() };
    if (typeof obj.reason === "string") ref.reason = obj.reason;
    refs.push(ref);
  }
  return refs.length > 0 ? refs : undefined;
}

/** Map a validated raw concept into an ExtractedConcept. */
function mapRawConcept(c: RawConcept): ExtractedConcept {
  const provenance = typeof c.provenance_state === "string" &&
    PROVENANCE_STATE_VALUES.includes(c.provenance_state as ProvenanceState)
    ? (c.provenance_state as ProvenanceState)
    : undefined;
  return {
    concept: plainConceptTitle(c.concept as string),
    summary: c.summary as string,
    is_new: c.is_new as boolean,
    tags: Array.isArray(c.tags) ? (c.tags as string[]) : undefined,
    confidence: typeof c.confidence === "number" ? c.confidence : undefined,
    provenanceState: provenance,
    contradictedBy: coerceContradictedBy(c.contradicted_by),
  };
}

/**
 * Build a system prompt for generating a seed page (overview / comparison /
 * entity) declared in the project's schema config. Seed pages weave together
 * material from related concept pages rather than from raw source files.
 * @param seed - Seed page definition pulled from the schema.
 * @param rule - Per-kind rule (used for the description and link minimum).
 * @param relatedPagesContent - Concatenated content of related concept pages.
 * @returns System prompt string for the page generation call.
 */
export function buildSeedPagePrompt(
  seed: SeedPage,
  rule: PageKindRule,
  relatedPagesContent: string,
): string {
  const minLinks = rule.minWikilinks;
  const linkExpectation = minLinks > 0
    ? `Include at least ${minLinks} [[wikilinks]] to related pages.`
    : "Use [[wikilinks]] when referencing other pages.";
  return [
    ...withLangLine(
      `You are a wiki author. Write a ${seed.kind} page titled "${seed.title}".`,
      `Page-kind guidance: ${rule.description}`,
      `Summary line for context: ${seed.summary}`,
      "Draw facts only from the related wiki pages provided below.",
      linkExpectation,
      "Write in a neutral, informative tone. Be concise but thorough.",
    ),
    ...systemPolicyLines(),
    "\n\n--- RELATED PAGES ---\n\n",
    relatedPagesContent,
  ].join("\n");
}

/**
 * Parse the JSON tool output from concept extraction into typed objects.
 * @param toolOutput - Raw JSON string returned from the extract_concepts tool.
 * @returns Array of ExtractedConcept objects.
 */
export function parseConcepts(toolOutput: string): ExtractedConcept[] {
  return readConceptExtraction(toolOutput, false) ?? [];
}

/** Distinguish an explicit no-concepts success from unusable model output. */
export function parseConceptExtraction(toolOutput: string): ExtractedConcept[] | undefined {
  return readConceptExtraction(toolOutput, true);
}

/** Parse legacy output permissively or require a complete opt-in extraction. */
function readConceptExtraction(toolOutput: string, strict: boolean): ExtractedConcept[] | undefined {
  try {
    const parsed = JSON.parse(toolOutput);
    let concepts: unknown = parsed?.concepts;
    if (typeof concepts === "string") concepts = JSON.parse(concepts);
    if (!Array.isArray(concepts)) return undefined;
    const valid = concepts.filter(isValidRawConcept);
    // A partial response cannot safely withdraw any previous assignments.
    if (strict && valid.length !== concepts.length) return undefined;
    return valid.map(mapRawConcept);
  } catch {
    return undefined;
  }
}
