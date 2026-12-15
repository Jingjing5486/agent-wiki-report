import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {inspectBase, prepare, verifyIngest, guardSource, attachOwners} from '../incremental.mjs';
import {sha} from '../snapshot.mjs';

test('reuse only verified old evidence and stop on stale data',async t=>{
  const out=await mkdtemp(path.join(tmpdir(),'wiki-cache-'));
  t.after(()=>rm(out,{recursive:true,force:true}));
  const cur=path.join(out,'cur'), nxt=path.join(out,'nxt');
  for (const dir of ['sources','.llmwiki','wiki/concepts']) await mkdir(path.join(cur,dir),{recursive:true});
  const hash=sha('original');
  const api={slugify:x=>x,parseFrontmatter:JSON.parse};
  await writeFile(path.join(cur,'sources/a.md'),'original');
  await writeFile(path.join(cur,'.llmwiki/state.json'),JSON.stringify({sources:{'a.md':{hash,concepts:['shared','other']}}}));
  for(const title of ['shared','other']) {
    const meta={title,sources:['a.md'],evidenceRefs:[{source:'a.md',sourceHash:hash,ranges:[{start:1,end:1}]}]};
    await writeFile(path.join(cur,'wiki/concepts',title+'.md'),JSON.stringify({meta,body:'old'}));
  }
  await prepare(await inspectBase(cur,api),nxt,out);
  await writeFile(path.join(nxt,'sources/b.md'),'new');
  await verifyIngest(nxt,1);
  assert.throws(()=>guardSource('a.md'),/forbidden/);
  guardSource('b.md');
  const fresh=[{sourceFile:'b.md',sourceContent:'new',concepts:[{concept:'shared'}]}];
  const result=await attachOwners(fresh,{readSource:async()=> 'original'});
  assert.equal(result[1].reused,true);
  assert.equal(result[1].sourceContent,'original');
  assert.equal(result[1].concepts.length,2);
  await assert.rejects(attachOwners(fresh,{readSource:async()=> 'tampered'}),/Stale/);
  await writeFile(path.join(cur,'sources/a.md'),'changed');
  await assert.rejects(inspectBase(cur,api),/Changed/);
});
