"""Offline acceptance checks on a completed add-only experiment and its immutable cur."""
import collections
import hashlib
import json
from pathlib import Path
import sys

run = Path(sys.argv[1])
read = lambda file: json.loads((run/file).read_text())
before, after = (read('snapshots/'+name+'.json') for name in ('before','after'))
meta = read('manifest.json')
base = Path(meta['basePath'])
assert not meta['freshWiki'] and run.resolve() != base.resolve()
for file, digest in before['sources'].items():
    assert after['sources'][file] == digest
    assert hashlib.sha256((base/'sources'/file).read_bytes()).hexdigest() == digest
for slug, old in before['pages'].items():
    assert hashlib.sha256((base/'wiki/concepts'/(slug+'.md')).read_bytes()).hexdigest()==old['hash']
    assert slug in after['pages']
fresh = set(after['sources'])-set(before['sources'])
assert len(fresh)==len(meta['inputs'])
calls = read('statistics/llm-calls.json')
assert {c['source'] for c in calls if c['role']=='extract.source'}==fresh
deps = read('snapshots/dependencies.json')
writes = {w['concept']:w for w in read('statistics/concepts.json')}
for d in deps:
    assert before['sources'][d['source']]==d['hash']
    for slug in d['shared']:
        assert d['source'] in writes[slug]['sources']
for w in writes.values():
    assert fresh.intersection(w['sources']), 'Unrelated old-page rewrite'
for f, entry in before['state'].items():
    assert set(entry['concepts'])<=set(after['state'][f]['concepts'])
summary = read('statistics/summary.json')
assert summary['balanced'] and summary['incremental']['oldExtractions']==0
rows = read('statistics/incremental-cost.json')
assert sum(r['calls'] for r in rows)==len(calls)
for field in ('input','output'):
    assert sum(r[field] for r in rows)==sum(c[field+'Tokens'] for c in calls)
assert len(read('statistics/page-changes.json'))==len(set(before['pages'])|set(after['pages']))
print('PASS',len(fresh),'new,',len(deps),'cached,',len(writes),'writes')
