"""Resolve topic identities while keeping evidence bound to its extraction task."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from difflib import SequenceMatcher
from itertools import islice, zip_longest

from .registry import normalize
from .schema import validate_joint, cite_pages, require


def extract(client, job, catalog):
    sid, unit, sections, name = job
    payload = {"source_id": sid, "source_name": name, "sections": sections,
               "pages": unit["pages"], "registry": catalog,
               "max_topics_per_unit": client.config["max_topics_per_unit"]}
    return client.ask("joint", payload, lambda v: validate_joint(v, payload), f"{sid}/{unit['unit_id']}")


def resolve(client, registry, candidates, label):
    # Work on a private registry. Only a completely validated batch is published.
    staged = deepcopy(registry)
    ids, pending = {}, {}
    def attach(book, cid, target):
        sid, uid, action = candidates[cid]
        tid = book.register({**action, "existing_topic_id": target}, sid, uid)
        book.topics[tid]["contributions"][-1].update(candidate_id=cid, extracted_title=action["title"])
        return tid

    for cid, (_, _, action) in candidates.items():
        if action.get("existing_topic_id"):
            ids[cid] = attach(staged, cid, action["existing_topic_id"])
    for cid, (_, _, action) in candidates.items():
        if cid in ids:
            continue
        matches = {staged.names[k] for n in [action["title"], *action.get("aliases", [])]
                   if (k := normalize(n)) in staged.names}
        if len(matches) == 1:
            ids[cid] = attach(staged, cid, matches.pop())
        else:
            pending[cid] = action
    if not pending:
        return staged, ids

    catalog = staged.catalog()
    shortlisted = {}
    for action in pending.values():
        title = normalize(action["title"])
        def similarity(topic):
            return max(SequenceMatcher(None, title, normalize(n)).ratio()
                       for n in [topic["title"], *topic["aliases"]])
        for topic in sorted(catalog, key=similarity, reverse=True)[:5]:
            tid = topic["id"]
            first = staged.topics[tid]["contributions"][0]
            shortlisted[tid] = {**topic, "example": first["paragraphs"][0]["text"][:320]}
    def apply(value):
        rows = value.get("assignments") if isinstance(value, dict) else None
        require(isinstance(rows, list), "缺少 assignments")
        targets = {}
        for row in rows:
            require(isinstance(row, dict), "无效归并记录")
            cid, target = row.get("candidate_id"), row.get("target_id")
            require(isinstance(cid, str) and cid in pending and cid not in targets, "候选重复或未知")
            require(isinstance(target, str) and (target in pending or target in shortlisted), "非法归并目标")
            targets[cid] = target
        require(targets.keys() == pending.keys(), "归并必须覆盖全部候选")
        book, resolved = deepcopy(staged), ids.copy()
        for cid in pending:
            if targets[cid] == cid:
                tid = attach(book, cid, None)
                require(tid not in resolved.values() and tid not in staged.topics, "新主题名称或别名冲突")
                resolved[cid] = tid
        for cid, target in targets.items():
            if cid in resolved:
                continue
            require(target in shortlisted or targets.get(target) == target, "禁止链式或循环归并")
            resolved[cid] = attach(book, cid, resolved.get(target, target))
        return book, resolved

    if len(pending) == 1 and not catalog:
        cid = next(iter(pending))
        return apply({"assignments": [{"candidate_id": cid, "target_id": cid}]})
    payload = {"candidates": [{"candidate_id": cid, "title": a["title"], "aliases": a.get("aliases", []),
                               "evidence": [p["text"][:320] for p in a["paragraphs"][:3]]}
                              for cid, a in pending.items()], "registry": list(shortlisted.values())}
    validated = None
    def validate(value):
        nonlocal validated
        validated = apply(value)

    client.ask("merge", payload, validate, label)
    return validated


def compile_batches(client, jobs_by_source, compiled, registry, save):
    size = client.config.get("batch_size", 3)
    jobs = (job for row in zip_longest(*jobs_by_source) for job in row if job is not None)
    with ThreadPoolExecutor(max_workers=size) as pool:
        while batch := list(islice(jobs, size)):
            catalog = registry.catalog()
            futures = [pool.submit(extract, client, job, catalog) for job in batch]
            candidates, records = {}, []
            for (sid, unit, _, _), future in zip(batch, futures):
                joint = future.result()
                uid = unit["unit_id"]
                keys = []
                for i, action in enumerate(joint["topics"], 1):
                    cid = f"{sid}/{uid}/{i}"
                    candidates[cid] = (sid, uid, action)
                    keys.append(cid)
                records.append((sid, unit, joint, keys))
            registry, ids = resolve(client, registry, candidates, f"{batch[0][0]}/{batch[0][1]['unit_id']}/merge")
            for sid, unit, joint, keys in records:
                result = compiled[sid]
                for summary in joint["summaries"]:
                    result["section_paragraphs"].setdefault(summary["section_id"], []).extend(
                        cite_pages(summary["paragraphs"], sid))
                result["units"].append({"id": unit["unit_id"], "page_numbers": [p["page"] for p in unit["pages"]],
                                        "topic_ids": list(dict.fromkeys(ids[k] for k in keys))})
            save(registry)
    return registry
