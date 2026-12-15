/** Concurrent-safe benchmark tracing. Never records prompts, responses or credentials. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const storage = new AsyncLocalStorage();
const ordinals = new Map();

/** Return serializable attribution, excluding internal state. */
export function context() { return storage.getStore() ?? {}; }

/** Persist each event immediately so interrupted runs retain consumed usage. */
export function event(type, data = {}) {
  if (!process.env.WIKI_PROFILE_EVENTS) return;
  appendFileSync(process.env.WIKI_PROFILE_EVENTS,
    JSON.stringify({ schemaVersion: 1, runId: process.env.LLMWIKI_USAGE_EXECUTION_ID, type, at: new Date().toISOString(), pid: process.pid, ...context(), ...data }) + '\n');
}

/** Errors contain category and status only: provider messages may expose request contents. */
function errorInfo(error) {
  return { errorName: error?.name ?? 'Error', status: error?.status,
    issueCodes: error?.issues?.map(item => item.code) };
}

/** Time a task and attach child calls using AsyncLocalStorage, safe under p-limit. */
export async function span(stage, attributes, work) {
  const parent = context();
  const spanId = randomUUID();
  const key = `${parent.spanId ?? 'root'}:${stage}`;
  const ordinal = (ordinals.get(key) ?? 0) + 1;
  ordinals.set(key, ordinal);
  const own = { ...parent, ...attributes, stage, spanId, parentId: parent.spanId, ordinal };
  if (stage === 'llm.logical') own.logicalCallId = spanId;
  if (stage === 'api.provider') own.providerCallId = spanId;
  return storage.run(own, async () => {
    const started = performance.now();
    event('start');
    const progress = stage.startsWith('phase.') || stage.startsWith('compile.');
    if (progress) console.log('[start]', stage);
    try {
      const result = await work();
      const outcome = stage === 'extract.source' ? { conceptCount: result?.concepts?.length, failed: result?.failed === true }
        : stage === 'judge.claim' ? { score: result?.score }
          : stage === 'write.page' ? { candidateId: result?.candidate?.id, failed: Boolean(result?.error) } : {};
      if (progress) console.log('[done]', stage, ((performance.now() - started) / 1000).toFixed(2), 's');
      event('end', { ok: true, ms: performance.now() - started, ...outcome });
      return result;
    } catch (error) {
      event('end', { ok: false, ms: performance.now() - started, ...errorInfo(error) });
      throw error;
    }
  });
}

/** Capture SDK-internal HTTP retries separately from provider-level retries. */
export function installFetchTrace() {
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const captured = context();
    const requestId = randomUUID();
    const start = performance.now();
    const emit = (data) => storage.run(captured, () => event('http', { requestId, ...data }));
    try {
      const response = await original(...args);
      emit({ phase: 'headers', status: response.status, ms: performance.now() - start });
      return response;
    } catch (error) {
      emit({ phase: 'error', ms: performance.now() - start, ...errorInfo(error) });
      throw error;
    }
  };
}

export {guardSource, newOnly, attachOwners} from './incremental.mjs';
