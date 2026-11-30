"""Load candidate pages, embed their title and summary, and compare page scope."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import unicodedata
import urllib.request
from dataclasses import dataclass

import numpy as np
import yaml


@dataclass(frozen=True)
class Page:
    title: str
    slug: str
    summary: str
    sources: tuple
    existing: bool
    normalized: str
    companies: frozenset
    periods: frozenset


def normalize(texts):
    """Use ICU to make traditional/simplified and width variants comparable."""
    exe = shutil.which("uconv") or "/opt/homebrew/opt/icu4c/bin/uconv"
    lines = [unicodedata.normalize("NFKC", s).replace("\n", " ") for s in texts]
    result = subprocess.run([exe, "-x", "Traditional-Simplified"], input="\n".join(lines),
                            text=True, check=True, capture_output=True)
    return result.stdout.lower().split("\n")


def period(text):
    """Read explicit year-quarter identity; prefer title periods over summary comparisons."""
    quarters = dict(zip("一二三四1234", "12341234"))
    found = {f"{y}Q{quarters[q]}" for y, q in re.findall(r"(20\d\d)\s*年?\s*第?([一二三四1-4])季度", text)}
    found.update(f"20{y}Q{q}" for q, y in re.findall(r"([1-4])q(\d{2})(?!\d)", text))
    found.update(f"{y}Q{q}" for y, q in re.findall(r"(20\d\d)\s*q([1-4])", text))
    return found or set(re.findall(r"20\d\d", text))


def make_page(raw, normalized, existing):
    title, summary, source = normalized
    companies = r"腾讯|美团|阿里巴巴|京东|百度|哔哩哔哩|快手|网易|携程|贝壳"
    issuers = re.findall(companies, title) or re.findall(companies, source) or re.findall(companies, summary[:32])
    periods = set()
    if re.search("业绩|现金流|发行|回购|盈利|股息|收入|资本开支", title):
        periods = period(title) or period(summary[:65])
    return Page(raw["title"], raw["slug"], raw["summary"], tuple(raw["sources"]), existing,
                title, frozenset(issuers), frozenset(periods))


def records(path):
    """Yield detached snapshot records or candidate/page records from a directory."""
    if path.is_file():
        for line in path.read_text().splitlines():
            yield json.loads(line)
        return
    for item in sorted(path.iterdir()):
        if item.suffix == ".json":
            yield json.loads(item.read_text())
        elif item.suffix == ".md":
            data = yaml.safe_load(item.read_text().split("---", 2)[1])
            yield dict(data, slug=item.stem)


def load_pages(folder, existing=False):
    """Read title, summary and evidence without embedding the page body."""
    rows = []
    for data in records(folder):
        if not all(isinstance(data.get(k), str) and data[k] for k in ("title", "summary", "slug")):
            raise ValueError(f"Missing page identity or summary: {folder}")
        if not isinstance(data.get("sources"), list) or not all(isinstance(s, str) for s in data["sources"]):
            raise ValueError(f"Invalid sources: {folder}")
        rows.append(data)
    norms = iter(normalize([x for r in rows for x in (r["title"], r["summary"], " ".join(r["sources"]))]))
    return [make_page(r, (next(norms), next(norms), next(norms)), existing) for r in rows]


def scope_issue(a, b):
    """Flag conflicting known issuers, periods, and asymmetric overview/detail scopes."""
    if a.companies and b.companies and a.companies.isdisjoint(b.companies):
        return "公司不同"
    if a.periods and b.periods and a.periods.isdisjoint(b.periods):
        return "报告期不同"
    short, long = sorted((a.normalized, b.normalized), key=len)
    if short in long and re.search(r"[与及和、]", long.replace(short, "", 1)):
        return "标题增加并列主题"
    return ""


def api(endpoint, path, data=None):
    body = None if data is None else json.dumps(data).encode()
    request = urllib.request.Request(endpoint + path, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=240) as response:
        return json.load(response)


def vectors(pages, model, cache, cached_digest=None, endpoint="http://127.0.0.1:11434"):
    """Cache by model digest and exact ordered input, then normalize for cosine."""
    inputs = [p.title + "\n" + p.summary for p in pages]
    digest = cached_digest
    if not digest:
        models = api(endpoint, "/api/tags")["models"]
        digest = next(m["digest"] for m in models if m["name"] == model)
    key = hashlib.sha256(json.dumps([digest, inputs], ensure_ascii=False).encode()).hexdigest()
    cache.mkdir(parents=True, exist_ok=True)
    dest = cache / (key + ".npy")
    if dest.exists():
        matrix = np.load(dest, allow_pickle=False)
    else:
        if cached_digest:
            raise ValueError("No exact offline cache match for this model and input")
        rows = []
        for i in range(0, len(inputs), 12):
            batch = inputs[i:i+12]
            result = api(endpoint, "/api/embed", {"model": model, "input": batch, "truncate": False})
            if len(result["embeddings"]) != len(batch):
                raise ValueError("Incomplete embedding response")
            rows.extend(result["embeddings"])
        matrix = np.asarray(rows, dtype=np.float32)
        temp = cache / f"{key}.{os.getpid()}.npy"
        np.save(temp, matrix)
        temp.replace(dest)
    lengths = np.linalg.norm(matrix, axis=1, keepdims=True)
    if len(matrix) != len(inputs) or not np.isfinite(matrix).all() or not np.all(lengths > 0):
        raise ValueError("Invalid embedding matrix")
    return matrix / lengths, digest, key
