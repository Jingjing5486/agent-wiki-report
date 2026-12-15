"""Compare published content and pending revisions independently, without LLM calls."""
import collections
import difflib
import json
import re
import hashlib

CITE = re.compile(r'\^\[([^\]\n]+)\]')
LINK = re.compile(r'\[\[([^\]\n]+)\]')


def classify(old, new):
    if not old:
        return 'NEW'
    if not new:
        return 'DELETED'
    if old['hash'] == new['hash']:
        return 'UNCHANGED'
    a, b = old['body'], new['body']
    if a == b:
        return 'METADATA_ONLY'
    if CITE.sub('', a) == CITE.sub('', b):
        return 'CITATION_ONLY'
    def unlink(text):
        return LINK.sub(lambda m: m[1].split('|')[-1], text)
    if unlink(a) == unlink(b):
        return 'LINK_ONLY'
    return 'BODY_CHANGED'


def changes(before, after, out):
    out.mkdir(parents=True,exist_ok=True)
    for i, slug in enumerate(sorted(set(before)|set(after))):
        old, new = before.get(slug), after.get(slug)
        kind = classify(old,new)
        row = dict(slug=slug,change=kind)
        a, b = old or {}, new or {}
        for key in ('id','hash','recordHash'):
            row['before_'+key], row['after_'+key] = a.get(key), b.get(key)
        for key, regex in [('citations',CITE),('links',LINK)]:
            x,y = [collections.Counter(regex.findall(r.get('body',''))) for r in (a,b)]
            row[key+'_added'] = list((y-x).elements())
            row[key+'_removed'] = list((x-y).elements())
        row['sources_added'] = sorted(set(b.get('meta',{}).get('sources',[]))-set(a.get('meta',{}).get('sources',[])))
        row['conflict'] = b.get('meta',{}).get('conflictStatus')
        if kind!='UNCHANGED':
            file = out/f'{i:04}.diff'
            def lines(page):
                return (json.dumps(page.get('meta',{}),ensure_ascii=False,indent=2)+'\n'+page.get('body','')).splitlines(True)
            file.write_text(''.join(difflib.unified_diff(lines(a),lines(b),'cur/'+slug,'nxt/'+slug)))
            row['diff'] = str(file.relative_to(out.parent.parent))
        yield row


def incremental(trace, summary, sources, concepts, calls, write):
    root = trace.root
    folder = root/'statistics'
    read = lambda rel: json.loads((root/rel).read_text())
    a,b = [read('snapshots/'+name+'.json') for name in ('before','after')]
    deps = read('snapshots/dependencies.json')
    old = set(a['sources'])
    fresh = set(b['sources'])-old
    if not all(r['source'] in fresh for r in sources):
        raise ValueError('Unexpected historical extraction')
    reused = {d['source'] for d in deps}
    write(folder,'dependency-expansion',deps)
    write(folder,'source-changes',[dict(source=f,status='new' if f in fresh else 'cached' if f in reused else 'unchanged',
         before=a['sources'].get(f),after=b['sources'][f]) for f in sorted(b['sources'])])
    pages = list(changes(a['pages'],b['pages'],root/'diffs/pages'))
    pending = list(changes(a['pending'],b['pending'],root/'diffs/pending'))
    write(folder,'page-changes',pages)
    write(folder,'candidate-changes',pending)
    write(folder,'citation-changes',[r for r in pages if r['citations_added'] or r['citations_removed']])
    drafts = {}
    for file in (root/'reports/candidates').glob('*.json'):
        c= json.loads(file.read_text())
        drafts[c['slug']] = dict(body=re.sub(r'\A---\r?\n.*?\r?\n---\r?\n','',c['body'],flags=re.S),
                                  meta={'sources':c['sources']},id=c['id'],hash=hashlib.sha256(c['body'].encode()).hexdigest())
    previous = {k:v for k,v in {**a['pending'],**a['pages']}.items() if k in drafts}
    # Use the actual Markdown portions of both versions for candidate diffs.
    previous = {k:{**v,'meta':{'sources':v['meta']['sources']}} for k,v in previous.items()}
    rows = list(changes(previous,drafts,root/'diffs/drafts'))
    by_slug = {r['concept']:r for r in concepts}
    for r in rows:
        w = by_slug[r['slug']]
        r.update(held=w['hold_reasons'],input=w['inputTokens'],output=w['outputTokens'],offPeak=w['offPeak'])
    write(folder,'draft-changes',rows)
    groups = collections.defaultdict(list)
    for c in calls:
        if c['role']=='write.feedback':
            group = '旧页写入' if c['concept'] in a['pages'] else '旧候选写入' if c['concept'] in a['pending'] else '新页写入'
            if c['attempt']>1:
                group += '重试'
        elif c['role']=='extract.source':
            group = '新来源抽取'
        else:
            group = '候选评估' if (c['evalPage'] or '').startswith('candidate:') else '发布后评估'
        groups[group].append(c)
    metrics=[]
    for group, records in groups.items():
        def amount(k):
            return sum(r[k] for r in records) if all(r[k] is not None for r in records) else None
        metrics.append(dict(stage=group,calls=len(records),input=amount('inputTokens'),output=amount('outputTokens'),
                            seconds=amount('wall_seconds'),offPeak=amount('offPeak'),peak=amount('peak')))
    write(folder,'incremental-cost',metrics)
    counts = collections.Counter(r['change'] for r in pages)
    targets = set(by_slug)
    selected = read('reports/selection.json')
    judged = sum(r['semanticChecked'] for r in selected)
    new_judged = sum(bool(r['semanticChecked']) for r in selected)
    live = read('reports/live-eval.json').get('citationSupport') or {}
    changed = {r['slug'] for r in pages if r['change'] not in ('UNCHANGED','DELETED')}
    checked = {j['pageSlug'].removeprefix('concepts/') for j in live.get('judgements',[])}
    failed = [r['concept'] for r in concepts if r['generation_failed']]
    info=dict(failedPages=failed,liveChangedPagesChecked=len(changed & checked),newSources=len(fresh),oldExtractions=0,reusedSources=len(reused),pageChanges=dict(counts),
              oldTargets=len(targets & set(a['pages'])),oldPendingTargets=len(targets & set(a['pending'])),
              judgedCurrent=judged,judgedPages=new_judged,byStage=metrics)
    summary['incremental'] = info
    lines=['# 增量结果','',f"来源 {len(old)} → {len(b['sources'])}，新增 {len(fresh)}，旧来源重抽 0，旧来源参与写页 {len(reused)}。",
           f"副本正式页 {len(a['pages'])} → {len(b['pages'])}，待审 {len(a['pending'])} → {len(b['pending'])}。",
           f"本轮写页 {len(targets)}，已有正式页 {info['oldTargets']}，命中历史候选 {info['oldPendingTargets']}。本轮候选抽检 {judged} 条，涉及 {new_judged} 页。",
           '页面变化 '+str(dict(counts)),'','|阶段|调用|输入|输出|调用累计秒|空闲估费（元）|','|---|---:|---:|---:|---:|---:|']
    for m in metrics:
        lines.append('|'+ '|'.join(str(round(v,5)) if isinstance(v,float) else str(v) for v in list(m.values())[:-1])+'|')
    lines += ['',f"发布后抽检覆盖本轮变化页面 {len(changed & checked)}/{len(changed)}。失败页 {', '.join(failed) or '无'}。",
              '累计秒含并行。文件变化不能直接代表事实增量。副本待人工审核。']
    lines += ['', '|写页目标|来源类型|结果|输入|输出|重试|','|---|---|---|---:|---:|---:|']
    for slug,w in by_slug.items():
        kind = '旧页' if slug in a['pages'] else '历史候选' if slug in a['pending'] else '新页'
        outcome = '失败' if w['generation_failed'] else ', '.join(w['hold_reasons'] or []) or ('已发布' if slug in b['pages'] else '未发布')
        lines.append(f"|{slug}|{kind}|{outcome}|{w['inputTokens']}|{w['outputTokens']}|{w['writer_retries']}|")
    (folder/'incremental-summary.md').write_text('\n'.join(lines)+'\n')
    return lines[2:6]+[next(s for s in lines if s.startswith('发布后抽检覆盖'))]
