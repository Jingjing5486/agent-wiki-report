/** Persist exhausted drafts outside the candidate queue, preserving every attempt for diagnosis. */
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { PageWriteFailure } from "./page-write-issues.js";

/** Refuse escaped state directories; use random filenames independent of model-supplied slugs. */
export async function recordPageWriteFailure(root: string, failure: PageWriteFailure): Promise<void> {
  const base = await realpath(root);
  const state = path.join(base, ".llmwiki");
  await mkdir(state, { recursive: true });
  if (await realpath(state) !== state) throw new Error("Unsafe state directory for failed drafts");
  const directory = path.join(state, "write-failures");
  await mkdir(directory, { recursive: true });
  if (await realpath(directory) !== directory) throw new Error("Unsafe failed-draft directory");
  await writeFile(path.join(directory, `${randomUUID()}.json`), JSON.stringify(failure, null, 2), { flag: "wx", mode: 0o600 });
}
