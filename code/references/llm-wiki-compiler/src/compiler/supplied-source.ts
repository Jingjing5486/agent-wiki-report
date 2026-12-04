/** Original-coordinate view of the text actually supplied to a page-writing call.
 * Keep the Map<string,string> seam for existing callers while storing sparse coordinates
 * separately; omitted lines cannot accidentally become blank but valid source evidence.
 */
const coordinates = new WeakMap<Map<string, string>, Map<string, Map<number, string>>>();
const partialFiles = new WeakMap<Map<string, string>, Set<string>>();
/** Parse numbered material without renumbering gaps or overwriting repeated source blocks. */
export function parseSuppliedSources(combined: string, existing: string): Map<string, string> {
  const sources = new Map<string, string>();
  const files = new Map<string, Map<number, string>>();
  const partial = new Set<string>();
  const blocks = combined.split(/--- SOURCE: (.*?) ---\n\n/);
  for (let i = 1; i + 1 < blocks.length; i += 2) {
    const file = blocks[i], body = blocks[i + 1];
    const lines = files.get(file) ?? new Map<number, string>();
    if (body.includes("[SOURCE EXCERPTS:") || body.includes("truncated for prompt budget")) partial.add(file);
    for (const line of body.split("\n")) {
      const match = /^ *(\d+) \| ([\s\S]*)$/.exec(line);
      if (match && !match[2].includes("truncated for prompt budget")) lines.set(Number(match[1]), match[2]);
    }
    files.set(file, lines);
    sources.set(file, [...lines.values()].join("\n"));
  }
  if (existing) sources.set("existing-page", existing);
  coordinates.set(sources, files);
  partialFiles.set(sources, partial);
  return sources;
}
/** Return only spans whose every original line was actually visible to the model. */
export function suppliedSpan(sources: Map<string, string>, file: string, start: number, end: number): string | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return undefined;
  const sparse = coordinates.get(sources)?.get(file);
  if (sparse) {
    if (end - start + 1 > sparse.size) return undefined;
    const result: string[] = [];
    for (let line = start; line <= end; line++) {
      const text = sparse.get(line);
      if (text === undefined) return undefined;
      result.push(text);
    }
    return result.join("\n");
  }
  const lines = sources.get(file)?.split("\n");
  return lines && end <= lines.length ? lines.slice(start - 1, end).join("\n") : undefined;
}
/** File-level citations are allowed only when the complete source was supplied. */
export function suppliedWholeFile(sources: Map<string, string>, file: string): boolean {
  const sparse = coordinates.get(sources)?.get(file);
  return sources.has(file) && !partialFiles.get(sources)?.has(file) &&
    (!sparse || (sparse.has(1) && [...sparse.keys()].every(line => line <= sparse.size)));
}
