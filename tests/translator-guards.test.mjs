import test from 'node:test';
import assert from 'node:assert/strict';
import {MAX_TRANSLATION_INPUT,bareMessages,buildTranslationMessages,echoesPrompt,parseContext,splitForModel,unwrapDelimited,usableTranslation} from '../translation-guards.mjs';

test('an endpoint that answers with its own prompt is rejected, a real translation is not',()=>{
  // Both strings were rows of a real meeting transcript: the model translated the instructions.
  const leaked=[
    '保留名称、数字、单位、产品名称及语气。仅返回简化中文翻译。',
    '由于调查是在奥克兰进行的，我选择将内容翻译成简体中文。请保留名称、数字、单位、产品名称以及语气。仅返回简体中文翻译。之前的上下文（无需翻译，仅用于消歧义）：["x"]',
    'Preserve names, numbers, units, product names and tone. Return only the Simplified Chinese translation.',
  ];
  for(const text of leaked){
    assert.equal(echoesPrompt(text),true,text.slice(0,24));
    assert.equal(usableTranslation(text),false);
  }
  for(const text of ['问题只是他们无法转移到另一个AP，对吧？','谢谢。','The problem only they cannot move to another AP, right?']){
    assert.equal(echoesPrompt(text),false,text);
    assert.equal(usableTranslation(text),true);
  }
  assert.equal(usableTranslation(''),false);
  assert.equal(usableTranslation('   '),false);
  assert.equal(usableTranslation(undefined),false);
});

test('a long fragment is split under the limit without losing or splitting words',()=>{
  const long=Array(6).fill("todd you got putting a gator digger joggers sunday and as a union the i don't pull your type").join(' ');
  const chunks=splitForModel(long);
  assert.ok(chunks.length>1);
  assert.ok(chunks.every(chunk=>chunk.length<=MAX_TRANSLATION_INPUT));
  assert.equal(chunks.join(' ').replace(/\s+/g,' '),long.replace(/\s+/g,' '));
  assert.deepEqual(splitForModel('short'),['short']);
  for(const chunk of splitForModel(Array(200).fill('word').join(' '))) assert.ok(chunk.length<=MAX_TRANSLATION_INPUT);
  const zh=Array(16).fill('这是一段用来验证中文按句号和逗号切分的测试文本，确保不会在词语中间被硬生生截断。').join('');
  const zhChunks=splitForModel(zh);
  assert.ok(zhChunks.length>1);
  assert.ok(zhChunks.every(chunk=>chunk.length<=MAX_TRANSLATION_INPUT));
  assert.ok(zhChunks.slice(0,-1).every(chunk=>/[。，？！；]$/.test(chunk)),'splits on Chinese sentence/clause punctuation');
});

test('parseContext and buildTranslationMessages encode src/dst pairs as chat history without JSON in system prompt',()=>{
  const pairs=parseContext([
    JSON.stringify({src:'Open InCAM Pro.',dst:'打开 InCAM Pro。'}),
    'Second sentence without translation yet.',
  ]);
  assert.deepEqual(pairs,[
    {src:'Open InCAM Pro.',dst:'打开 InCAM Pro。'},
    {src:'Second sentence without translation yet.',dst:''},
  ]);
  const messages=buildTranslationMessages({
    source:'en',
    sourceName:'English',
    targetName:'Simplified Chinese',
    chunk:'Check its layout.',
    terms:[['InCAM Pro','InCAM Pro']],
    contextPairs:pairs,
  });
  assert.equal(messages[0].role,'system');
  assert.ok(messages[0].content.includes('Glossary: InCAM Pro => InCAM Pro.'));
  assert.ok(!messages[0].content.includes('[{"src"'));
  assert.deepEqual(messages.slice(1),[
    {role:'user',content:'Open InCAM Pro.'},
    {role:'assistant',content:'打开 InCAM Pro。'},
    {role:'user',content:'Check its layout.'},
  ]);
});

test('the retry prompt carries no system role, preserves glossary terms when provided, and strips delimiters',()=>{
  const messages=bareMessages('Simplified Chinese','JST, JST, PST, PST');
  assert.equal(messages.length,1);
  assert.equal(messages[0].role,'user');
  assert.ok(messages[0].content.includes('JST, JST, PST, PST'));
  const withTerms=bareMessages('Simplified Chinese','Use InCAM Pro now',[['InCAM Pro','InCAM Pro']]);
  assert.equal(withTerms.length,1);
  assert.equal(withTerms[0].role,'user');
  assert.ok(withTerms[0].content.includes('InCAM Pro'));
  assert.equal(echoesPrompt(withTerms[0].content),false);
  assert.equal(unwrapDelimited('<t>JST, JST, PST, PST</t>'),'JST, JST, PST, PST');
  assert.equal(unwrapDelimited('  谢谢。 '),'谢谢。');
  assert.equal(unwrapDelimited(null),'');
});
