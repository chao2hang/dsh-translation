import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {matcher,normalizeTerms,readTerms,saveTerms,canonicalize} from '../glossary.mjs';
test('glossary persists original spelling, deduplicates, validates and clears',async()=>{const d=await mkdtemp(join(tmpdir(),'mt-glossary-'));try{const p=join(d,'terms.json');assert.deepEqual(await readTerms(p),[]);await saveTerms([' InCAM Pro ','incam pro','C++',''],p);assert.deepEqual((await readTerms(p)).map(t=>t.name),['InCAM Pro','C++']);assert.equal(normalizeTerms(Array.from({length:250},(_,i)=>`Term ${i}`)).length,250);assert.equal(canonicalize('vxlan ldaps odb++ income',['VLAN','LDAP','ODB++','InCAM']),'vxlan ldaps ODB++ income');assert.equal(canonicalize('use INCAM PRO and c++, not xincam pro',['InCAM Pro','C++']),'use InCAM Pro and C++, not xincam pro');assert.throws(()=>normalizeTerms(['x'.repeat(65)]));await saveTerms([],p);assert.deepEqual(await readTerms(p),[]);}finally{await rm(d,{recursive:true,force:true});}});

test('matcher normalizes aliases and CJK terms without spaces while preserving word boundaries on Latin terms',()=>{
  const m=matcher(normalizeTerms([
    {name:'InCAM Pro',aliases:['incam','印CAM'],translation:'InCAM Pro'},
    {name:'深度求索',aliases:['Deep Seek'],translation:'DeepSeek'},
  ]));
  const latin=m('Please open incam today, not xincam');
  assert.equal(latin.normalized,'Please open InCAM Pro today, not xincam');
  assert.deepEqual(latin.hits.map(h=>h.name),['InCAM Pro']);

  const cjk=m('我们正在测试印CAM和深度求索的识别效果');
  assert.equal(cjk.normalized,'我们正在测试InCAM Pro和深度求索的识别效果');
  assert.deepEqual(cjk.hits.map(h=>h.name),['InCAM Pro','深度求索']);
});
