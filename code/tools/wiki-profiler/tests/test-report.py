"""Recompute the historical benchmark in isolation, leaving the original untouched."""
import json
import pathlib
import subprocess
import sys
import tempfile

tool = pathlib.Path(__file__).resolve().parents[1]
original = pathlib.Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    run = pathlib.Path(tmp)
    for name in ('events.jsonl', 'reports', 'usage', 'manifest.json', 'result.json'):
        (run/name).symlink_to(original/name)
    subprocess.run([sys.executable, tool/'report.py', run], check=True)
    stats = run/'statistics'
    summary = json.loads((stats/'summary.json').read_text())
    result = summary['result']
    assert [result[k] for k in ('sources','candidates','published','held')] == [10,74,70,4]
    assert summary['balanced'] and summary['receipt_count']==181
    assert sorted(r['usage_receipts'] for r in summary['by_model'])==[11,170]
    assert summary['writer_retries']==46
    assert sum(r['tokens'] for r in summary['retryAnalysis'])==649266
    assert round(sum(r['offPeak'] for r in summary['retryAnalysis']),4)==1.4852
    assert [r['peak'] for r in summary['concurrency']]==[5,5,5,1]
    all_cost = next(r for r in summary['costs'] if r['task']=='全流程')
    assert (all_cost['input'], all_cost['output'])==(1512994,177517)
    assert round(all_cost['seconds'],2)==493.19 and round(all_cost['offPeak'],4)==4.8781
    print((stats/'summary.md').read_text())
