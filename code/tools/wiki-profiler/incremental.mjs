import {cp, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {sha,snapshot,treeHash} from './snapshot.mjs';

const save = (file,data) => writeFile(file, JSON.stringify(data,null,2));
let active;

export async function inspectBase(base,api) {
  const digest = await treeHash(base);
  const before = await snapshot(base,api);
  const {sources,state,pages,pending} = before;
  const owners = new Map();
  for (const [file, entry] of Object.entries(state)) {
    if (sources[file] !== entry.hash) throw new Error('Changed/missing baseline source: '+file);
    for (const slug of entry.concepts) {
      if (!pages[slug]?.meta.sources?.includes(file)) throw new Error('Missing cached assignment: '+slug);
    }
  }
  const lines = new Map();
  for (const [slug,{meta}] of Object.entries({...pending,...pages})) {
    if (meta.orphaned) continue;
    if (api.slugify(meta.title)!==slug) throw new Error('Invalid cached identity: '+slug);
    for (const file of meta.sources) {
      if (!Object.hasOwn(sources,file)) throw new Error('Missing source: '+file);
      if (!lines.has(file)) lines.set(file,(await readFile(path.join(base,'sources',file),'utf8')).split('\n').length);
      const refs = meta.evidenceRefs?.filter(r=>r.source===file);
      if (!refs?.length || refs.some(r=>r.sourceHash!==sources[file] || !r.ranges?.length ||
        r.ranges.some(v=>!Number.isInteger(v.start)||!Number.isInteger(v.end)||v.start<1||v.end<v.start||v.end>lines.get(file)))) {
        throw new Error('No verified extraction evidence for '+slug+' / '+file);
      }
      if (!owners.has(file)) owners.set(file,new Map());
      // Preserve the contributor's metadata, never use held prose as evidence.
      owners.get(file).set(slug,{concept:meta.title,summary:pages[slug] ? meta.summary : '',
        is_new:false,evidenceRefs:refs,confidence:meta.confidence,provenanceState:meta.provenanceState});
    }
  }
  if (!Object.keys(sources).length || !Object.keys(pages).length) throw new Error('Empty baseline');
  console.log('[cache]',Object.keys(sources).length,'sources,',Object.keys(pages).length,'pages,',Object.keys(pending).length,'held');
  return {base,before,digest,owners,api};
}

export async function prepare(cache,root,output) {
  await cp(cache.base,root,{recursive:true,force:false,errorOnExist:true});
  if (await treeHash(root)!==cache.digest) throw new Error('Baseline copy mismatch');
  const dir = path.join(output,'snapshots');
  await mkdir(dir);
  await save(path.join(dir,'before.json'),cache.before);
  active = {...cache,root,dir};
}

export async function verifyIngest(root,added) {
  const {before,api} = active;
  const next = await snapshot(root,api);
  const hashes = new Set(Object.values(before.sources));
  for (const [f,h] of Object.entries(before.sources)) {
    if (next.sources[f]!==h) throw new Error('Baseline source overwritten: '+f);
  }
  active.fresh = new Set(Object.keys(next.sources).filter(f=>!Object.hasOwn(before.sources,f)));
  if (active.fresh.size!==added) throw new Error('Expected distinct new source files');
  for (const f of active.fresh) {
    if (hashes.has(next.sources[f])) throw new Error('Duplicate source: '+f);
    hashes.add(next.sources[f]);
  }
}

export function guardSource(file) {
  if (active && !active.fresh.has(file)) throw new Error('Old-source extraction forbidden: '+file);
}

export function newOnly(changes) {
  return active ? changes.filter(c=>active.fresh.has(c.file)) : changes;
}

// The native merger only writes fresh targets. Cached results supply evidence,
// including all old assignments so approval cannot truncate source ownership.
export async function attachOwners(extractions,access) {
  if (!active) return;
  const {api,owners,before,dir,fresh} = active;
  if (extractions.length!==fresh.size || extractions.some(r=>r.failed || !fresh.has(r.sourceFile))) {
    throw new Error('Incomplete new-source extraction');
  }
  await save(path.join(dir,'new-concepts.json'),extractions.map(r=>({
    source:r.sourceFile,hash:sha(r.sourceContent),concepts:r.concepts,
  })));
  const targets = new Set(extractions.flatMap(r=>r.concepts.map(c=>api.slugify(c.concept))));
  const deps = [];
  const result = [...extractions];
  for (const [file,concepts] of owners) {
    const shared = [...concepts.keys()].filter(slug=>targets.has(slug));
    if (!shared.length) continue;
    const sourceContent = await access.readSource(file);
    if (sha(sourceContent)!==before.sources[file]) throw new Error('Stale cached source: '+file);
    const selected = [...concepts].filter(([slug])=>shared.includes(slug) || before.state[file]?.concepts.includes(slug));
    result.push({sourceFile:file,sourcePath:path.join('sources',file),sourceContent,
      concepts:selected.map(([,c])=>c),reused:true});
    deps.push({source:file,shared,hash:before.sources[file],cachedConcepts:selected.length});
  }
  await save(path.join(dir,'dependencies.json'),deps);
  console.log('[cache] reused',deps.length,'sources for',targets.size,'targets');
  return result;
}

export async function finish(cache,root,output) {
  const after = await snapshot(root,cache.api);
  await save(path.join(output,'snapshots/after.json'),after);
  if (await treeHash(cache.base)!==cache.digest) throw new Error('Baseline changed during run');
  for (const [file,entry] of Object.entries(cache.before.state)) {
    if (entry.concepts.some(slug=>!after.state[file]?.concepts.includes(slug))) throw new Error('Lost old ownership: '+file);
  }
}
