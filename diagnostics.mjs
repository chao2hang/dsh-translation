import {appendFileSync,existsSync,mkdirSync,renameSync,rmSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
const dir=join(homedir(),'.dsh','translator','logs');
const file=join(dir,'diagnostic.jsonl');
// Only call with classified lifecycle fields and bounded metadata (sizes, codes, statuses).
// Never pass upstream response bodies, translated text, audio, API keys, cookies or tokens.
export function diagnostic(event,fields={}) {
  try {
    mkdirSync(dir,{recursive:true});
    if(existsSync(file)&&statSync(file).size>=512*1024){rmSync(file+'.1',{force:true});renameSync(file,file+'.1');}
    appendFileSync(file,JSON.stringify({time:new Date().toISOString(),event,...fields})+'\n',{mode:0o600});
  } catch { /* diagnostics must never interrupt capture */ }
}
