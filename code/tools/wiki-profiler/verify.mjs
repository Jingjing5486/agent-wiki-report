/** No-network verification of concurrency attribution, actual usage, corrective rewrite and HTTP retry tracking. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { span, installFetchTrace } from './trace.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wiki-profiler-test-'));
process.env.WIKI_PROFILE_EVENTS = path.join(root, 'events.jsonl');
process.env.LLMWIKI_USAGE_DIRECTORY = path.join(root, 'usage');
process.env.LLMWIKI_USAGE_EXECUTION_ID = 'mock-verification';
process.env.LLMWIKI_PROVIDER = 'openai';
process.env.LLMWIKI_MODEL = 'mock';
process.env.OPENAI_API_KEY = 'test-only-not-a-credential';
process.env.OPENAI_BASE_URL = 'https://mock.invalid/v1';
const counts = new Map();

/** SDK receives realistic usage and tool output; first writer response intentionally lacks a citation. */
globalThis.fetch = async (_url, options) => {
  const request = JSON.parse(options.body);
  const writer = request.tools?.[0]?.function.name === 'write_page';
  const key = writer ? 'writer' : request.messages.at(-1).content;
  const attempt = (counts.get(key) ?? 0) + 1;
  counts.set(key, attempt);
  await new Promise(resolve => setTimeout(resolve, key === 'alpha' ? 30 : 5));
  if (key === 'alpha' && attempt === 1) return new Response(JSON.stringify({ error: { message: 'retry-test' } }),
    { status: 429, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
  const result = { pageMarkdown: attempt === 1 ? '收入为8亿元。' : '收入为8亿元。^[source.md:1-1]',
    relatedConcepts: [], factConflicts: [] };
  const message = writer ? { role: 'assistant', tool_calls: [{ id: 'tool', type: 'function',
    function: { name: 'write_page', arguments: JSON.stringify(result) } }] } : { content: key };
  return new Response(JSON.stringify({ id: `${key}-${attempt}`, model: 'mock',
    choices: [{ index: 0, finish_reason: 'stop', message }],
    usage: { prompt_tokens: writer ? 100 : 11, completion_tokens: writer ? 20 : 3 } }),
  { headers: { 'content-type': 'application/json' } });
};
installFetchTrace();
const api = await import(pathToFileURL(path.resolve(process.argv[2])));
const results = await Promise.all(['alpha', 'beta'].map(source => span('extract.source', { source },
  () => api.callClaude({ system: 'test', messages: [{ role: 'user', content: source }] }))));
assert.deepEqual(results, ['alpha', 'beta']);
await span('write.page', { concept: 'test-concept' }, () => api.writePageWithFeedback({
  system: 'test', slug: 'test-concept', title: 'test', sources: new Map([['source.md', '收入为8亿元。']]),
  sourceFiles: ['source.md'], combinedContent: '收入为8亿元。', rebuild: false, allowedSlugs: new Set(),
}));
const events = (await readFile(process.env.WIKI_PROFILE_EVENTS, 'utf8')).trim().split('\n').map(JSON.parse);
const usage = events.filter(e => e.type === 'usage');
assert.equal(usage.length, 4);
assert.equal(usage.filter(e => e.source === 'alpha').length, 1);
assert.equal(usage.filter(e => e.source === 'beta').length, 1);
assert.equal(usage.filter(e => e.concept === 'test-concept').length, 2);
assert.equal(usage.reduce((n, e) => n + e.inputTokens, 0), 222);
assert.equal(events.filter(e => e.type === 'validation-failure').length, 1);
assert.equal(events.filter(e => e.type === 'http' && e.status === 429).length, 1);
assert.equal(events.filter(e => e.type === 'start' && e.stage === 'llm.logical' && e.concept).length, 2);
assert.equal((await readdir(process.env.LLMWIKI_USAGE_DIRECTORY)).length, usage.length);
assert(!JSON.stringify(events).includes(process.env.OPENAI_API_KEY));
console.log(JSON.stringify({ status: 'passed', receipts: usage.length, inputTokens: 222, outputTokens: 46,
  writerAttempts: 2, validationFailures: 1, sdkHttpRetries: 1, parallelSources: 2, root }));
