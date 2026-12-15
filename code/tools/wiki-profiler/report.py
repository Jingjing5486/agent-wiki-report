"""Aggregate benchmark events into reconciled stage/source/concept/request tables.

Input and output tokens come only from provider receipts. Durations are wall
times; nested and concurrent task durations are explicitly not additive.
"""
import collections
import csv
import html
import json
import pathlib
import statistics
import sys


def read_json(file, default=None):
    """Read optional reports, including partially completed benchmark runs."""
    return json.loads(file.read_text()) if file.exists() else default


def write_table(folder, name, rows):
    """Emit UTF-8 BOM CSV files usable in Excel, retaining null as a blank cell."""
    (folder / (name + '.json')).write_text(json.dumps(rows, ensure_ascii=False, indent=2))
    if not rows:
        return
    fields = list(dict.fromkeys(k for row in rows for k in row))
    with (folder / (name + '.csv')).open('w', encoding='utf-8-sig', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for row in rows:
            writer.writerow({k: json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v
                             for k, v in row.items()})


def counters(receipts):
    """Known totals never imply that requests with missing usage cost zero."""
    receipts = list(receipts)
    result = {'usage_receipts': len(receipts)}
    for field in ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']:
        known = [r[field] for r in receipts if r.get(field) is not None]
        result[field] = sum(known) if known or not receipts else None
        result[field + '_unknown_receipts'] = len(receipts) - len(known)
    return result


class Trace:
    """Index parent relationships so concurrent requests retain correct ownership."""
    def __init__(self, root):
        self.root = root
        file = root / 'events.jsonl'
        self.events = [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []
        self.starts = {e['spanId']: e for e in self.events if e['type'] == 'start'}
        self.ends = {e['spanId']: e for e in self.events if e['type'] == 'end'}
        self.usage = list({e['eventId']: e for e in self.events if e['type'] == 'usage'}.values())
        self.chain_cache = {}

    def chain(self, event):
        """Include the event's span and all enclosing spans, nearest first."""
        key = event.get('spanId')
        if key not in self.chain_cache:
            current, result, seen = key, [], set()
            while current in self.starts and current not in seen:
                seen.add(current)
                result.append(self.starts[current])
                current = result[-1].get('parentId')
            self.chain_cache[key] = result
        return self.chain_cache[key]

    def under(self, event, span):
        return any(item['spanId'] == span['spanId'] for item in self.chain(event))

    def metrics(self, span):
        """One task's elapsed time and inclusive provider usage."""
        end = self.ends.get(span['spanId'], {})
        descendants = [e for e in self.usage if self.under(e, span)]
        http = [e for e in self.events if e['type'] == 'http' and self.under(e, span)]
        return {'stage': span['stage'], 'spanId': span['spanId'], 'startedAt': span['at'],
                'wall_seconds': round(end['ms'] / 1000, 4) if 'ms' in end else None,
                'ok': end.get('ok'), 'http_requests': len(http),
                'http_errors': sum(e.get('phase') == 'error' or e.get('status', 200) >= 400 for e in http),
                **counters(descendants)}

    def sum_ms(self, spans):
        return round(sum(self.ends.get(s['spanId'], {}).get('ms', 0) for s in spans) / 1000, 4)


def request_rows(trace):
    """Report every logical model call; SDK retries remain separately visible."""
    rows = []
    for s in trace.starts.values():
        if s['stage'] != 'llm.logical':
            continue
        chain = trace.chain(s)
        providers = [e for e in trace.starts.values() if e['stage'] == 'api.provider' and trace.under(e, s)]
        role = next((x['stage'] for x in chain if x['stage'] in ['write.feedback', 'judge.claim', 'extract.source']), 'other')
        rows.append({**trace.metrics(s), 'role': role, 'attempt': s['ordinal'],
                     'source': s.get('source'), 'concept': s.get('concept'), 'evalPage': s.get('evalPage'),
                     'claimId': s.get('claimId'), 'tools': s.get('tools'),
                     'provider_calls': len(providers), 'provider_seconds_sum': trace.sum_ms(providers),
                     'logical_minus_provider_seconds': round(max(0, trace.sum_ms([s]) - trace.sum_ms(providers)), 4),
                     'retry_category': ('writer-validation' if role == 'write.feedback' else 'judge-output')
                     if s['ordinal'] > 1 else 'first-attempt'})
    return rows


def concept_rows(trace, selection):
    """Separate writer retries from downstream semantic holds and their actual rewrite count."""
    by_target = {s['target'].removeprefix('concepts/'): s for s in selection}
    rows = []
    for s in trace.starts.values():
        if s['stage'] != 'write.page':
            continue
        logical = [e for e in trace.starts.values() if e['stage'] == 'llm.logical' and trace.under(e, s)]
        first, extra = logical[:1], logical[1:]
        extra_usage = [e for e in trace.usage if any(trace.under(e, a) for a in extra)]
        validations = [e for e in trace.events if e['type'] == 'validation-failure' and trace.under(e, s)]
        chosen = by_target.get(s.get('concept'), {})
        candidate_id = trace.ends.get(s['spanId'], {}).get('candidateId') or chosen.get('id')
        judge_spans = [e for e in trace.starts.values() if e['stage'] == 'judge.claim'
                       and candidate_id and e.get('evalPage', '').startswith('candidate:' + candidate_id + '@')]
        judge_usage = [e for e in trace.usage if any(trace.under(e, j) for j in judge_spans)]
        rows.append({'concept': s.get('concept'), 'title': s.get('title'), 'sources': s.get('sources'),
                     **trace.metrics(s), 'writer_attempts': len(logical), 'writer_retries': max(0, len(logical) - 1),
                     'first_attempt_seconds': trace.sum_ms(first), 'extra_writer_seconds': trace.sum_ms(extra),
                     'extra_writer_inputTokens': counters(extra_usage)['inputTokens'],
                     'extra_writer_outputTokens': counters(extra_usage)['outputTokens'],
                     'validation_failures': len(validations), 'issue_codes': [e['issueCodes'] for e in validations],
                     'candidateId': candidate_id, 'generation_failed': trace.ends.get(s['spanId'], {}).get('failed'),
                     'hold_reasons': chosen.get('reasons'), 'full_eval_judged_claims': chosen.get('semanticChecked', 0),
                     'full_eval_not_sampled': chosen.get('notSampled', 0),
                     'full_eval_seconds': trace.sum_ms(judge_spans),
                     'full_eval_inputTokens': counters(judge_usage)['inputTokens'],
                     'full_eval_outputTokens': counters(judge_usage)['outputTokens'],
                     'semantic_failure_automatic_rewrites': chosen.get('automaticSemanticRewrites', 0)})
    return rows


def source_rows(trace):
    """Extract source-level wall times and actual aggregate model consumption."""
    rows = []
    for s in trace.starts.values():
        if s['stage'] != 'extract.source':
            continue
        calls = [e for e in trace.starts.values() if e['stage'] == 'llm.logical' and trace.under(e, s)]
        rows.append({'source': s.get('source'), **trace.metrics(s),
                     'concept_count': trace.ends.get(s['spanId'], {}).get('conceptCount'),
                     'extraction_failed': trace.ends.get(s['spanId'], {}).get('failed'),
                     'logical_calls': len(calls), 'model_call_seconds_sum': trace.sum_ms(calls)})
    return rows


def aggregate(trace, stages, sources, concepts, root):
    """Reconcile authoritative receipt files against event totals and top-level phases."""
    files = list((root / 'usage').glob('*.json'))
    raw = [read_json(f) for f in files]
    phase_ids = [s for s in trace.starts.values() if s['stage'].startswith('phase.')]
    unassigned = [e['eventId'] for e in trace.usage if sum(trace.under(e, s) for s in phase_ids) != 1]
    model_groups = collections.defaultdict(list)
    for e in trace.usage:
        model_groups[(e['provider'], e['model'], e['operation'])].append(e)
    return {'result': read_json(root / 'result.json', {'status': 'running'}),
            'total': counters(trace.usage), 'by_model': [dict(provider=k[0], model=k[1], operation=k[2], **counters(v))
                                                     for k, v in model_groups.items()],
            'receipt_count': len(raw), 'receipt_ids_match': {r['eventId'] for r in raw} == {r['eventId'] for r in trace.usage},
            'receipt_totals_match': counters(raw) == counters(trace.usage), 'unassigned_or_multiply_assigned_usage': unassigned,
            'writer_retries': sum(c['writer_retries'] for c in concepts),
            'extra_writer_inputTokens': sum(c['extra_writer_inputTokens'] or 0 for c in concepts),
            'extra_writer_outputTokens': sum(c['extra_writer_outputTokens'] or 0 for c in concepts),
            'extra_writer_seconds_sum': sum(c['extra_writer_seconds'] for c in concepts),
            'http_error_requests_without_reported_usage': sum(e['type'] == 'http' and
                (e.get('phase') == 'error' or e.get('status', 200) >= 400) for e in trace.events),
            'notes': ['Phase and nested stage rows overlap: do not sum them together.',
                      'Parallel source/page/API wall durations are service-time sums, not elapsed run time.',
                      'Unknown usage is not zero; failed HTTP attempts may have unreported server consumption.',
                      'Candidate full eval is sampled; not-sampled is not a semantic pass.',
                      'Semantic failures are held by the baseline; no automatic full-eval rewrite loop.']}


def html_table(rows, columns):
    """Render static, self-contained data tables with escaped values."""
    header = ''.join('<th>' + html.escape(c) + '</th>' for c in columns)
    body = ''.join('<tr>' + ''.join('<td>' + html.escape(str(row.get(c, ''))) + '</td>' for c in columns) + '</tr>' for row in rows)
    return '<table><thead><tr>' + header + '</tr></thead><tbody>' + body + '</tbody></table>'


def html_report(folder, summary, stages, sources, concepts):
    """Produce a standalone Chinese report, no CDN or external resource required."""
    sections = [('<h1>data2 编译耗时与 Token 基线</h1><p>状态：' + html.escape(summary['result']['status']) + '</p>'),
                '<p>下载：<a href="stages.csv">阶段统计</a> · <a href="sources.csv">Source 抽取</a> · '
                '<a href="concepts.csv">Concept 写页与重试</a> · <a href="llm-calls.csv">逐次大模型调用</a> · '
                '<a href="api-attempts.csv">API 尝试</a> · <a href="models.csv">按模型汇总</a></p>',
                '<p>Token 为接口实报。阶段有嵌套、任务有并行，耗时不可直接相加。未抽样不代表通过语义验证。</p>',
                '<p>配置：publication-updated；10 份 PDF；rough 文本层解析；DeepSeek V4 Pro；并发 5；输出上限 4096；'
                'bge-m3；语义合并阈值 0.83；candidate 和 live full eval 各抽样 20 条。未运行 vision OCR。</p>',
                '<h2>运行结果与主要发现</h2><pre>' + html.escape(json.dumps(summary.get('findings', {}), ensure_ascii=False, indent=2)) + '</pre>',
                '<h2>总消耗</h2>', html_table([summary['total']], ['usage_receipts', 'inputTokens', 'outputTokens',
                 'inputTokens_unknown_receipts', 'outputTokens_unknown_receipts']),
                '<h2>各阶段</h2>', html_table(stages, ['stage', 'wall_seconds', 'inputTokens', 'outputTokens', 'http_requests']),
                '<h2>每个 Source 的主题抽取</h2>', html_table(sources, ['source', 'concept_count', 'wall_seconds', 'inputTokens', 'outputTokens']),
                '<h2>每个 Concept 的写页与重试</h2>', html_table(concepts, ['concept', 'writer_attempts', 'wall_seconds',
                 'inputTokens', 'outputTokens', 'extra_writer_inputTokens', 'extra_writer_outputTokens', 'extra_writer_seconds',
                 'issue_codes', 'hold_reasons', 'full_eval_judged_claims', 'full_eval_not_sampled'])]
    style = 'body{font:14px system-ui;margin:32px;color:#17212b}table{border-collapse:collapse;margin:20px 0}td,th{border:1px solid #ccd5df;padding:8px;text-align:left}th{background:#eef3f8;position:sticky;top:0}td{max-width:360px;overflow-wrap:anywhere}'
    (folder / 'report.html').write_text('<!doctype html><html lang="zh"><meta charset="utf-8"><title>Wiki 基线统计</title><style>'
                                       + style + '</style>' + ''.join(sections) + '</html>')


def findings(trace, sources, concepts, root):
    """Distinguish reported semantic outcomes from deterministic validation retries."""
    candidate = read_json(root / 'reports/candidate-full.json', {})
    live = read_json(root / 'reports/live-eval.json', {}).get('citationSupport') or {}
    selection = read_json(root / 'reports/selection.json', [])
    mean = lambda values: round(statistics.mean(values), 2) if values else None
    return {'每source平均抽取秒': mean([r['wall_seconds'] for r in sources if r['wall_seconds'] is not None]),
            '每source平均输入tokens': mean([r['inputTokens'] for r in sources if r['inputTokens'] is not None]),
            '每source平均输出tokens': mean([r['outputTokens'] for r in sources if r['outputTokens'] is not None]),
            '每concept平均写页秒含重写': mean([r['wall_seconds'] for r in concepts if r['wall_seconds'] is not None]),
            '每concept平均输入tokens含重写': mean([r['inputTokens'] for r in concepts if r['inputTokens'] is not None]),
            '每concept平均输出tokens含重写': mean([r['outputTokens'] for r in concepts if r['outputTokens'] is not None]),
            '写页尝试次数分布': dict(collections.Counter(r['writer_attempts'] for r in concepts)),
            '重写额外输入tokens': sum(r['extra_writer_inputTokens'] or 0 for r in concepts),
            '重写额外输出tokens': sum(r['extra_writer_outputTokens'] or 0 for r in concepts),
            '重写调用耗时之和秒_不可视为端到端延长': round(sum(r['extra_writer_seconds'] for r in concepts), 2),
            '校验失败事件分类': dict(collections.Counter(c for e in trace.events if e['type'] == 'validation-failure' for c in set(e['issueCodes']))),
            '候选评估抽样': candidate.get('coverage'),
            '候选语义评估失败留审': [s['target'] for s in selection if 'full-eval-held' in s['reasons']],
            '合并页脚本策略留审': [s['target'] for s in selection if 'merged-page-script-hold' in s['reasons']],
            '语义评估失败自动重写次数': 0,
            'live抽样结果': {k: live.get(k) for k in ['sampledCount', 'totalCitations', 'meanScore', 'fullySupported', 'partiallySupported', 'unsupported', 'judgeErrors']}}


def publication_rows(root):
    """Reuse native executor timings for approval internals; these overlap phase.publish."""
    rows = []
    for file in sorted((root / 'reports').glob('publication-*.json')):
        for stage, ms in read_json(file, {}).get('timingsMs', {}).items():
            rows.append({'batch_report': file.name, 'stage': stage, 'wall_seconds': round(ms / 1000, 5)})
    return rows


def main(root):
    """Refresh all reports, including while the model pipeline is still running."""
    trace = Trace(root)
    folder = root / 'statistics'
    folder.mkdir(exist_ok=True)
    selection = read_json(root / 'reports/selection.json', [])
    stages = [trace.metrics(s) for s in trace.starts.values()
              if s['stage'] == 'run' or s['stage'].startswith(('phase.', 'compile.', 'finalize.', 'semantic.'))]
    sources, concepts, calls = source_rows(trace), concept_rows(trace, selection), request_rows(trace)
    ingested = read_json(root / 'reports/ingest.json', [])
    source_inputs = {item['filename']: item for item in ingested}
    for row in sources:
        receipt = source_inputs.get(row['source'], {})
        row.update(input_pdf=receipt.get('input'), source_chars=receipt.get('charCount'), truncated=receipt.get('truncated'))
    ingestion = [{'source': s.get('source'), **trace.metrics(s)} for s in trace.starts.values() if s['stage'] == 'ingest.source']
    providers = [{'source': s.get('source'), 'concept': s.get('concept'), 'evalPage': s.get('evalPage'),
                  'operation': s.get('operation'), 'attempt': s['ordinal'], **trace.metrics(s)}
                 for s in trace.starts.values() if s['stage'] == 'api.provider']
    summary = aggregate(trace, stages, sources, concepts, root)
    summary['findings'] = findings(trace, sources, concepts, root)
    for name, rows in [('stages', stages), ('ingestion', ingestion), ('sources', sources), ('concepts', concepts),
                       ('llm-calls', calls), ('api-attempts', providers), ('models', summary['by_model']),
                       ('publication-stages', publication_rows(root))]:
        write_table(folder, name, rows)
    (folder / 'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2))
    html_report(folder, summary, stages, sources, concepts)
    print(json.dumps({'status': summary['result']['status'], 'sources': len(sources), 'concepts': len(concepts),
                      'totals': summary['total'], 'receipt_totals_match': summary['receipt_totals_match']}, ensure_ascii=False))


if __name__ == '__main__':
    main(pathlib.Path(sys.argv[1]).resolve())
