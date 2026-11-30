"""Evaluate cosine thresholds on fixed labels and emit a reviewable canonicalization plan."""
import argparse
import csv
import json
from pathlib import Path
from collections import Counter
from dataclasses import replace
from itertools import combinations

from concepts import load_pages, scope_issue, vectors

GRID = [n / 100 for n in range(50, 100)]
RELATIONS = ("merge", "parallel", "hierarchy")


def pairs(pages, matrix):
    sims = matrix @ matrix.T
    return sorted(((float(sims[i, j]), i, j, scope_issue(a, b))
                   for (i, a), (j, b) in combinations(enumerate(pages), 2)),
                  key=lambda p: (-p[0], p[1], p[2]))


def clusters(pages, scores, cutoff):
    """Complete-link groups prevent bridging; never combine two distinct existing pages."""
    groups = {i: {i} for i in range(len(pages))}
    owner = {i: i for i in groups}
    eligible = {(i, j) for s, i, j, issue in scores if s >= cutoff and not issue}
    for score, i, j, issue in scores:
        if score < cutoff:
            break
        a, b = owner[i], owner[j]
        if issue or a == b:
            continue
        union = groups[a] | groups[b]
        if sum(pages[k].existing for k in union) > 1:
            continue
        if not all(tuple(sorted((x, y))) in eligible for x in groups[a] for y in groups[b]):
            continue
        groups[a] = union
        for k in groups.pop(b):
            owner[k] = a
    return owner, [sorted(g) for g in groups.values() if len(g) > 1]


def load_labels(path, pages):
    by_title = {p.title: i for i, p in enumerate(pages)}
    with path.open() as stream:
        labels = list(csv.DictReader(stream, delimiter="\t"))
    seen = set()
    for r in labels:
        key = tuple(sorted(by_title[r[k]] for k in ("left", "right")))
        if key in seen or key[0] == key[1] or r["relation"] not in RELATIONS or r["split"] not in ("calibration", "holdout"):
            raise ValueError(f"Invalid label: {r}")
        r["pair"] = key
        seen.add(key)
    return labels


def write_tsv(path, rows, columns=None):
    with path.open("w") as f:
        writer = csv.DictWriter(f, columns or list(rows[0]), delimiter="\t", lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def metrics(labels, decide):
    counts = Counter(r["relation"] for r in labels if decide(*r["pair"]))
    return {k: counts[k] for k in RELATIONS}


def evaluate(labels, pages, scores):
    lookup = {(i, j): (s, issue) for s, i, j, issue in scores}
    sweep = []
    for threshold in GRID:
        owner, _ = clusters(pages, scores, threshold)
        for split in ("calibration", "holdout"):
            subset = [r for r in labels if r["split"] == split]
            for method, func in (
                ("cosine", lambda i, j: lookup[i, j][0] >= threshold),
                ("guarded_groups", lambda i, j: owner[i] == owner[j])):
                sweep.append(dict(threshold=threshold, split=split, method=method, **metrics(subset, func)))
    return sweep


def select(sweep, method):
    """Lexicographic objective fixed before scoring: fewest false merges, most true, highest cutoff."""
    rows = [r for r in sweep if r["method"] == method and r["split"] == "calibration"]
    return min(rows, key=lambda r: (r["parallel"] + r["hierarchy"], -r["merge"], -r["threshold"]))["threshold"]


def overlay_existing(incoming, existing):
    """Preserve the published identity and retain sources from exact incoming matches."""
    def index(items):
        result = {p.slug: p for p in items}
        if len(result) != len(items):
            raise ValueError("Duplicate slug within input")
        return result

    index(existing)
    by_slug = index(incoming)
    for page in existing:
        new = by_slug.get(page.slug)
        if new:
            page = replace(page, sources=tuple(sorted(set(page.sources) | set(new.sources))))
        by_slug[page.slug] = page
    return list(by_slug.values())


def write_labeled_results(out, labels, scores, owner):
    lookup = {(i, j): (score, issue) for score, i, j, issue in scores}
    details = []
    for row in labels:
        i, j = row["pair"]
        score, issue = lookup[i, j]
        details.append(dict(split=row["split"], relation=row["relation"],
                            left=row["left"], right=row["right"], cosine=f"{score:.6f}",
                            scope=issue, grouped=owner[i] == owner[j]))
    write_tsv(out / "labeled-results.tsv", details)


def save_plan(out, pages, groups):
    plan = []
    for group in groups:
        members = sorted((pages[k] for k in group), key=lambda p: (not p.existing, p.slug))
        canonical = members[0]
        plan.append(dict(canonical=canonical.title, canonicalSlug=canonical.slug,
                         aliases=[{"title": p.title, "sources": list(p.sources)} for p in members[1:]],
                         sources=sorted({source for p in members for source in p.sources})))
    (out / "merge-plan.json").write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n")


def write_candidates(out, pages, scores, threshold, owner):
    rows = [dict(left=pages[i].title, right=pages[j].title, cosine=f"{score:.6f}",
                 scope=issue, grouped=owner[i] == owner[j])
            for score, i, j, issue in scores if score >= threshold]
    write_tsv(out / "candidate-pairs.tsv", rows, ["left", "right", "cosine", "scope", "grouped"])
    return len(rows)


def run(args):
    pages = load_pages(args.pages)
    if args.existing:
        # Existing identity wins when an incoming page already has its exact slug.
        existing = load_pages(args.existing, True)
        pages = overlay_existing(pages, existing)
    pages.sort(key=lambda p: p.slug)
    if len({p.slug for p in pages}) != len(pages) or len({p.title for p in pages}) != len(pages):
        raise ValueError("Input pages must have unique titles and slugs")
    labels = load_labels(args.labels, pages) if args.labels else []
    matrix, digest, key = vectors(pages, args.model, args.cache, args.cached_digest)
    scores = pairs(pages, matrix)
    args.out.mkdir(parents=True, exist_ok=True)
    if not labels:
        for name in ("thresholds.tsv", "labeled-results.tsv"):
            (args.out / name).unlink(missing_ok=True)
    threshold = args.threshold
    if labels:
        sweep = evaluate(labels, pages, scores)
        write_tsv(args.out / "thresholds.tsv", sweep)
        threshold = threshold if threshold is not None else select(sweep, "guarded_groups")
    if threshold is None or not 0 <= threshold <= 1:
        raise ValueError("Supply --labels or a threshold in [0,1]")
    owner, groups = clusters(pages, scores, threshold)
    if labels:
        write_labeled_results(args.out, labels, scores, owner)
    save_plan(args.out, pages, groups)
    above = write_candidates(args.out, pages, scores, threshold, owner)
    meta = dict(pages=len(pages), pairs=len(scores), model=args.model, digest=digest, dimensions=matrix.shape[1],
                cacheKey=key, threshold=threshold, groups=len(groups), above=above)
    if labels:
        meta["cosineOnlyThreshold"] = select(sweep, "cosine")
    (args.out / "run.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(meta)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("pages","out","cache"):
        parser.add_argument("--"+name,type=Path,required=True)
    parser.add_argument("--cached-digest",help="Offline mode: read an exact cache hit only")
    parser.add_argument("--existing",type=Path,help="Directory of published concept pages")
    parser.add_argument("--labels",type=Path)
    parser.add_argument("--threshold",type=float)
    parser.add_argument("--model",default="bge-m3:latest")
    run(parser.parse_args())
