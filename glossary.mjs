import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
export const glossaryPath=join(homedir(),'.dsh','translator','glossary.json');
function field(s,max=64){if(typeof s!=='string'||/[\x00-\x1f]/.test(s)||s.trim().length>max)throw Error(`术语字段无效或超过 ${max} 字符`);return s.trim().replace(/\s+/g,' ');}
export function normalizeTerms(lines){
 if(!Array.isArray(lines))throw Error('无效的术语表');const out=[],seen=new Set();
 for(const raw of lines){const r=typeof raw==='string'?{name:raw}:raw;const name=field(r?.name);if(!name||seen.has(name.toLowerCase()))continue;
 const aliases=r.aliases??[];if(!Array.isArray(aliases)||aliases.length>12)throw Error('每个术语最多 12 个别名');
 out.push({name,aliases:[...new Set(aliases.map(a=>field(a)).filter(Boolean))],category:field(r.category??'未分类',40)||'未分类',translation:field(r.translation??'',100),favorite:r.favorite===true});seen.add(name.toLowerCase());}return out;
}
export async function readTerms(path=glossaryPath){try{return normalizeTerms(JSON.parse(await readFile(path,'utf8')));}catch(e){if(e.code==='ENOENT')return [];throw e;}}
export async function saveTerms(lines,path=glossaryPath){const terms=normalizeTerms(lines),tmp=path+'.'+randomUUID();await mkdir(dirname(path),{recursive:true});try{await writeFile(tmp,JSON.stringify(terms),{mode:0o600,flag:'wx'});await rename(tmp,path);}finally{await rm(tmp,{force:true});}return terms;}
export function matcher(terms){
 const map=new Map();
 for(const r of terms){
  map.set(r.name.toLowerCase(),r);
  for(const a of r.aliases??[]){const k=a.toLowerCase();if(k&&!map.has(k))map.set(k,r);}
 }
 const escape=t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
 const part=k=>{
  const head=/^[a-z0-9_]/i.test(k)?'(?<![A-Za-z0-9_])':'';
  const tail=/[a-z0-9_]$/i.test(k)?'(?![A-Za-z0-9_])':'';
  return head+escape(k)+tail;
 };
 const keys=[...map.keys()].sort((a,b)=>b.length-a.length);
 const re=keys.length?new RegExp('(?:'+keys.map(part).join('|')+')','giu'):null;
 return text=>{const hits=new Set();const normalized=re?text.replace(re,m=>{const r=map.get(m.toLowerCase());if(!r)return m;hits.add(r);return r.name;}):text;return {normalized,hits:[...hits]};};
}
export function canonicalize(text,terms){return matcher(normalizeTerms(terms))(text).normalized;}
