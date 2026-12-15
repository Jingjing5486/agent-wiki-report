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
import math
import datetime


def read_json(file, default=None):
    """Read optional reports, including partially completed benchmark runs."""
    return json.loads(file.read_text()) if file.exists() else default


def write_table(folder, name, rows):
    """Emit UTF-8 BOM CSV files usable in Excel, retaining null as a blank cell."""
    (folder / (name + '.json')).write_text(json.dumps(rows, ensure_ascii=False, indent=2))
    if not rows:
        (folder / (name + '.csv')).write_text('')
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
        file = (root / 'logs' if (root / 'logs/events.jsonl').exists() else root) / 'events.jsonl'
        if not file.exists():
            raise FileNotFoundError(file)
        self.events = [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []
        self.starts = {e['spanId']: e for e in self.events if e['type'] == 'start'}
        self.ends = {e['spanId']: e for e in self.events if e['type'] == 'end'}
        self.usage = list({e['eventId']: e for e in self.events if e['type'] == 'usage'}.values())
        self.chain_cache = {}
        self.index = collections.defaultdict(list)
        for e in self.events:
            key = e['stage'] if e['type'] == 'start' else e['type']
            if key not in ('usage', 'http', 'validation-failure', 'llm.logical', 'api.provider'):
                continue
            for parent in self.chain(e):
                self.index[parent['spanId'], key].append(e)

    def children(self, parent, kind):
        return self.index[parent['spanId'], kind]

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
        descendants = self.children(span, 'usage')
        http = self.children(span, 'http')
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
        providers = trace.children(s, 'api.provider')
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
    judges = collections.defaultdict(list)
    for event in trace.starts.values():
        if event['stage']=='judge.claim' and event.get('evalPage','').startswith('candidate:'):
            judges[event['evalPage'].split('@')[0].removeprefix('candidate:')].append(event)
    rows = []
    for s in trace.starts.values():
        if s['stage'] != 'write.page':
            continue
        logical = trace.children(s, 'llm.logical')
        first, extra = logical[:1], logical[1:]
        extra_usage = [e for a in extra for e in trace.children(a, 'usage')]
        validations = trace.children(s, 'validation-failure')
        chosen = by_target.get(s.get('concept'), {})
        candidate_id = trace.ends.get(s['spanId'], {}).get('candidateId') or chosen.get('id')
        judge_spans = judges.get(candidate_id, [])
        judge_usage = [e for j in judge_spans for e in trace.children(j, 'usage')]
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
        calls = trace.children(s, 'llm.logical')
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


def overview(text):
    # Only the headings and tables generated below are supported.
    blocks = []
    for block in text.split('\n\n'):
        lines = block.splitlines()
        if block.startswith('|'):
            keys = lines[0].strip('|').split('|')
            blocks.append(html_table([dict(zip(keys, row.strip('|').split('|'))) for row in lines[2:]], keys))
        elif block.startswith('## '):
            blocks.append('<h2>' + html.escape(block[3:]) + '</h2>')
        elif not block.startswith('# '):
            blocks.append('<p>' + '<br>'.join(map(html.escape, lines)) + '</p>')
    return ''.join(blocks)


def html_report(folder, summary, stages, sources, concepts):
    """Produce a standalone Chinese report, no CDN or external resource required."""
    sections = [('<h1>Wiki 编译耗时与 Token</h1><p>状态：' + html.escape(summary['result']['status']) + '</p>'),
                '<p>下载：<a href="stages.csv">阶段统计</a> · <a href="sources.csv">Source 抽取</a> · '
                '<a href="concepts.csv">Concept 写页与重试</a> · <a href="llm-calls.csv">逐次大模型调用</a> · '
                '<a href="api-attempts.csv">API 尝试</a> · <a href="models.csv">按模型汇总</a></p>',
                '<p>Token 为接口实报。阶段有嵌套、任务有并行，耗时不可直接相加。未抽样不代表通过语义验证。</p>',
                overview((folder / 'summary.md').read_text()),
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


def fee(receipts, pricing, band):
    if not receipts:
        return None
    amount = 0
    for r in receipts:
        rates = pricing['models'].get(r['model'], {}).get(band)
        i, h, o = (r.get(k) for k in ('inputTokens', 'cacheReadTokens', 'outputTokens'))
        if not rates or None in (i, h, o) or not 0 <= h <= i:
            return None
        amount += h*rates['cachedInput'] + (i-h)*rates['uncachedInput'] + o*rates['output']
    return amount / pricing['unit']


def summarize(trace, summary, stages, sources, concepts, calls, folder):
    meta = read_json(trace.root / 'manifest.json', {})
    prices = trace.root / 'pricing.json'
    pricing = read_json(prices if prices.exists() else pathlib.Path(__file__).parent / 'config/pricing.json')
    def fmt(x):
        return '未知' if x is None else (f'{x:,.0f}' if x == int(x) else f'{x:,.4f}')
    def ratio(a, b):
        return f'{a/b:.1%}' if b and a is not None else '—'
    def cost(rows, band='offPeak'):
        values = [r[band] for r in rows]
        return sum(values) if values and None not in values else None
    for row in sources + concepts + calls:
        events = trace.index[row['spanId'], 'usage']
        for band in ['offPeak', 'peak']:
            row[band] = fee(events, pricing, band)
    writers = [r for r in calls if r['role'] == 'write.feedback']
    retries = [r for r in writers if r['attempt'] > 1]
    issues = {(r['concept'], n+2): '+'.join(sorted(set(codes)))
              for r in concepts for n, codes in enumerate(r['issue_codes'])}
    groups = collections.defaultdict(list)
    for r in retries:
        groups[issues.get((r['concept'], r['attempt']), 'unknown')].append(r)
    def tokens(rows, field):
        vals = [r[field] for r in rows]
        return sum(vals) if None not in vals and not any(r[field+'_unknown_receipts'] for r in rows) else None
    def total(rows):
        pair = [tokens(rows,k) for k in ('inputTokens','outputTokens')]
        return sum(pair) if None not in pair else None
    def seconds(rows):
        def start(r):
            return datetime.datetime.fromisoformat(r['startedAt'].replace('Z','+00:00')).timestamp()
        if rows and all(r['wall_seconds'] is not None for r in rows):
            return max(start(r)+r['wall_seconds'] for r in rows)-min(start(r) for r in rows)
    segments = [s['wall_seconds'] for s in stages if s['stage'] in ('run','review-resume')]
    elapsed = sum(segments) if segments and None not in segments else None
    result = summary['result']
    count = len(meta.get('inputs', sources))
    complete = result['status'] in ('completed','partial')
    summary['balanced'] = (summary['receipt_ids_match'] and summary['receipt_totals_match']
        and not summary['unassigned_or_multiply_assigned_usage'] and trace.starts.keys()==trace.ends.keys()
        and all(c['usage_receipts'] for c in calls))
    lines = ['# Wiki 编译统计', '', f"{result['status']} · {count} PDF · {meta.get('model')} · 并发 {meta.get('concurrency')} · 每轮抽检上限 {meta.get('fullSample')}",
             f"候选 {result.get('candidates')} / 发布 {result.get('published')} / 留审 {result.get('held')} / LLM 调用 {len(calls)}",
             f"用量与事件核对 {summary['balanced']} · 价格版本 {pricing['version']} · 仅估算 LLM 空闲和高峰两种情景（元），缺少用量或单价时显示未知。",
             '', '## 1. 单位产出成本', '', '|任务|秒|输入|输出|空闲价|高峰价|','|---|---:|---:|---:|---:|---:|']
    costs = []
    def add(label, rows, duration, divisor=1):
        if not rows or not divisor:
            return
        values = [duration,tokens(rows,'inputTokens'),tokens(rows,'outputTokens'),cost(rows),cost(rows,'peak')]
        values = [x/divisor if x is not None else None for x in values]
        costs.append(dict(zip(['task','seconds','input','output','offPeak','peak'],[label]+values)))
        lines.append('|'+label+'|'+'|'.join(fmt(x) for x in values)+'|')
    for label, rows in [('抽取',sources),('写页',concepts)]:
        if rows:
            durations = [r['wall_seconds'] for r in rows]
            add(label+' 1 项均值',rows,sum(durations) if None not in durations else None,len(rows))
        if len(rows)>=10:
            add(label+' 最先启动 10 项',rows[:10],seconds(rows[:10]))
    add('全流程',calls,elapsed)
    add('每发布页分摊',calls,elapsed,result.get('published'))
    write_table(folder,'cost-analysis',costs)
    scale = []
    if complete and count and elapsed and calls and meta.get('freshWiki', True):
        lines.extend(['','按本批吞吐、缓存和抽检密度线性推演，单库扩展未测。','','|篇数|小时|空闲价|高峰价|','|---|---:|---:|---:|'])
        for n in (100,1000,10000):
            row = {'sources':n,'hours':elapsed*n/count/3600}
            for k, v in [('offPeak',cost(calls)),('peak',cost(calls,'peak')),('input',tokens(calls,'inputTokens')),('output',tokens(calls,'outputTokens'))]:
                row[k] = v*n/count if v is not None else None
            scale.append(row)
            lines.append(f"|{n}|{row['hours']:.2f}|{fmt(row['offPeak'])}|{fmt(row['peak'])}|")
    write_table(folder,'scale-estimation',scale)
    retried = sum(r['writer_retries']>0 for r in concepts)
    first = sum(r['writer_attempts']==1 and r['ok'] and not r['generation_failed'] for r in concepts)
    lines += ['', '## 2. 重写成本', '',
        f"首次写成 {ratio(first,len(concepts))}，重写 {retried}/{len(concepts)} 页（{ratio(retried,len(concepts))}），额外 {len(retries)} 次调用。",
        f"占写页 token {ratio(total(retries),total(writers))}，占写页空闲价费用 {ratio(cost(retries) if retries else 0,cost(writers))}。",
        '', '|原因|次数|占比|额外 token|空闲价|','|---|---:|---:|---:|---:|']
    reasons = []
    for reason, group in sorted(groups.items(),key=lambda item:-len(item[1])):
        share = ratio(len(group),len(retries))
        reasons.append(dict(reason=reason,count=len(group),share=share,tokens=total(group),offPeak=cost(group)))
        lines.append(f'|{reason}|{len(group)}|{share}|{total(group)}|{fmt(cost(group))}|')
    write_table(folder,'retry-analysis',reasons)
    coverage = summary['findings']['候选评估抽样'] or {}
    live = summary['findings']['live抽样结果']
    lines += ['', '## 3. 语义检查覆盖', '',
              f"候选 {coverage.get('judgedClaims')}/{coverage.get('eligibleClaims')}，发布后 {live['sampledCount']}/{live['totalCitations']}，发布后样本均分 {live['meanScore']}。未抽样不代表通过。",
              '', '## 4. 吞吐与延迟', '']
    if elapsed and complete:
        lines.append(f"每小时折算 {count*3600/elapsed:.1f} 篇，发布 {result['published']*3600/elapsed:.1f} 页。")
    lines += ['', '|任务|样本数|P50 秒|P95 秒|峰值并发|','|---|---:|---:|---:|---:|']
    concurrency = []
    for stage, rows in [('extract.source',sources),('write.page',concepts),('llm.logical',calls),
                        ('judge.claim',[trace.metrics(s) for s in trace.starts.values() if s['stage']=='judge.claim'])]:
        d = sorted(r['wall_seconds'] for r in rows if r['wall_seconds'] is not None)
        if not d:
            continue
        active = peak = 0
        for e in trace.events:
            if e.get('stage') == stage:
                active += (e['type']=='start')-(e['type']=='end')
                peak = max(peak,active)
        median, p95 = statistics.median(d),d[math.ceil(len(d)*.95)-1]
        concurrency.append(dict(stage=stage,peak=peak,median=median,p95=p95))
        lines.append(f'|{stage}|{len(d)}|{median:.2f}|{p95:.2f}|{peak}|')
    write_table(folder,'concurrency',concurrency)
    lines += ['', '## 5. 增量更新', '', '本次新建 Wiki，未测增量。', '', '## 6. 并发、资源与恢复', '',
              f"各阶段峰值见上表。编译配置上限 50。HTTP 异常 {summary['http_error_requests_without_reported_usage']} 次。排队、内存峰值和恢复成本未测。"]
    if not meta.get('freshWiki', True):
        lines[2] += ' · 新增输入批次'
        if len(segments)>1:
            lines.append('耗时为多段执行的累计时间，排除中断间隔。')
        from diff import incremental
        pos = lines.index('## 5. 增量更新')+2
        lines[pos:pos+1] = incremental(trace,summary,sources,concepts,calls,write_table) if complete else ['本次未完成，检查错误日志。']
    summary.update(costs=costs,concurrency=concurrency,retryAnalysis=reasons,projections=scale)
    (folder/'summary.md').write_text('\n'.join(lines)+'\n', encoding='utf8')


def main(root):
    """Refresh all reports, including while the model pipeline is still running."""
    trace = Trace(root)
    folder = root / 'statistics'
    folder.mkdir(exist_ok=True)
    selection = read_json(root / 'reports/selection.json', [])
    stages = [trace.metrics(s) for s in trace.starts.values()
              if s['stage'] in ('run','review-resume') or s['stage'].startswith(('phase.', 'compile.', 'finalize.', 'semantic.'))]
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
    summarize(trace, summary, stages, sources, concepts, calls, folder)
    for name, rows in [('stages', stages), ('ingestion', ingestion), ('sources', sources), ('concepts', concepts),
                       ('llm-calls', calls), ('api-attempts', providers), ('models', summary['by_model']),
                       ('publication-stages', publication_rows(root))]:
        write_table(folder, name, rows)
    (folder / 'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2))
    html_report(folder, summary, stages, sources, concepts)
    if summary['result']['status'] in ('completed','partial') and not summary['balanced']:
        raise SystemExit('Incomplete usage or span accounting, inspect statistics/summary.json')
    print('Report:', folder / 'report.html')
    print('Summary:', folder / 'summary.md')
    print('Wiki:', root / 'wiki-project/wiki/index.md')
    print(json.dumps({'status': summary['result']['status'], 'sources': len(sources), 'concepts': len(concepts),
                      'totals': summary['total'], 'receipt_totals_match': summary['receipt_totals_match']}, ensure_ascii=False))


if __name__ == '__main__':
    main(pathlib.Path(sys.argv[1]).resolve())
