import {createHash} from 'node:crypto';
import {readFile, readdir, lstat} from 'node:fs/promises';
import path from 'node:path';

export const sha = data => createHash('sha256').update(data).digest('hex');

export async function treeHash(root) {
  const hash = createHash('sha256');
  async function walk(file) {
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      for (const child of (await readdir(file)).sort()) await walk(path.join(file,child));
    } else if (stat.isFile()) {
      hash.update(JSON.stringify([path.relative(root,file),sha(await readFile(file))]));
    } else throw new Error('Unsupported link or special file: ' + file);
  }
  await walk(root);
  return hash.digest('hex');
}

export async function snapshot(root, api) {
  const json = async file => JSON.parse(await readFile(path.join(root,file),'utf8'));
  const sources = {}, pages = {}, pending = {};
  const state = (await json('.llmwiki/state.json')).sources;
  for (const file of await readdir(path.join(root,'sources'))) {
    if (file.endsWith('.md')) sources[file] = sha(await readFile(path.join(root,'sources',file)));
  }
  const describe = text => {
    const {meta,body} = api.parseFrontmatter(text);
    return {hash:sha(text),meta,body};
  };
  for (const file of await readdir(path.join(root,'wiki/concepts'))) {
    if (file.endsWith('.md')) pages[file.slice(0,-3)] = describe(await readFile(path.join(root,'wiki/concepts',file),'utf8'));
  }
  for (const file of await readdir(path.join(root,'.llmwiki/candidates')).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return [];
  })) {
    if (!file.endsWith('.json')) continue;
    const c = await json('.llmwiki/candidates/'+file);
    if (!c.candidateKind) pending[c.slug] = {...describe(c.body),id:c.id,recordHash:sha(JSON.stringify(c))};
  }
  return {sources,state,pages,pending};
}
