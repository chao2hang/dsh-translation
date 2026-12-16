import * as React from 'react';
import { createPortal } from 'react-dom';
import * as zod from 'zod';
import { installStyles } from './styles';
import css from './style.css';
import { formatTranscript } from './export.mjs';
const { useState, useEffect, useRef, useCallback } = React;
const NS = 'translator';
const h = React.createElement;
const CSS = css;
/* This plugin used to be installed as meeting-translator: copy its stored preferences and
   history to the translator.* keys once, so renaming does not lose data. */
const LEGACY_STORAGE_PREFIX = 'meeting-translator';
try {
  const legacyKeys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith(`${LEGACY_STORAGE_PREFIX}.`)) legacyKeys.push(key);
  }
  for (const key of legacyKeys) {
    const next = `translator${key.slice(LEGACY_STORAGE_PREFIX.length)}`;
    const value = localStorage.getItem(key);
    if (localStorage.getItem(next) === null && value !== null) localStorage.setItem(next, value);
    localStorage.removeItem(key);
  }
} catch {}
    /* Inlined from @deepseek-ai/dsh-typert-protocol/remote-info (a pure module with no runtime
       imports): the shared browser module table has no provider for that specifier, so the
       client row must bundle it directly to stay composable. */
/**
 * Retain one generated definition per endpoint without constructing parsers or projections.
 * The class instance builds its shared descriptor/method index on first access;
 * input schemas and JSON Schema projections are cached only when requested.
 * @param spec - compiler-produced method facts and Zod factories.
 * @param zod - the generated artifact's Zod runtime for named-input parsers.
 * @returns a lazy, mountable info instance with no registration or transport effects.
 */
function createTypertRemoteInfo(spec, zod) {
    return new RemoteInfo(spec, zod);
}
class RemoteInfo {
    spec;
    zod;
    index;
    constructor(spec, zod) {
        this.spec = spec;
        this.zod = zod;
    }
    get package() { return this.spec.package; }
    get descriptors() { return this.resolve().descriptors; }
    get methods() { return this.resolve().methods; }
    resolve() {
        if (this.index !== undefined)
            return this.index;
        const zod = this.zod;
        const descriptors = [];
        const methods = Object.create(null);
        for (const [endpoint, definition] of Object.entries(this.spec.methods)) {
            const separator = endpoint.indexOf('/');
            const namespace = endpoint.slice(0, separator);
            const method = endpoint.slice(separator + 1);
            const parameters = definition.parameters.map(parameter => ({ ...parameter, wire: parameter.wire ?? parameter.name }));
            const descriptor = {
                ...definition,
                id: `${this.spec.package}#${endpoint}`,
                namespace,
                method,
                parameters,
                result: definition.result.description === undefined ? definition.result : new ResultValue(definition.result),
            };
            if (definition.invocation.kind === 'direct') {
                const inputs = [];
                const direct = Object.assign(descriptor, {
                    input(options) {
                        const strict = options?.strict === true;
                        return inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zod);
                    },
                    invoke(remote, input, signal) {
                        const named = input;
                        const values = parameters.map(parameter => named[parameter.wire]);
                        if (definition.cancellation !== undefined)
                            values.push(signal);
                        // Namespace access retains the Gateway's mount checks and scoped receiver policy.
                        const receiver = Reflect.get(remote, namespace);
                        const call = Reflect.get(receiver, method);
                        return call.apply(receiver, values);
                    },
                });
                // The generated namespace return type is selected by this same descriptor's mode.
                methods[endpoint] = direct;
            }
            descriptors.push(descriptor);
        }
        return this.index = { descriptors, methods };
    }
}
/**
 * Narrow a Registry descriptor to its generated direct-method capabilities.
 * @param descriptor - a live descriptor, including possible source fallback or Context-only receivers.
 * @returns whether generated named input and direct invocation are available.
 */
function isTypertRemoteMethod(descriptor) {
    return descriptor.invocation.kind === 'direct' && descriptor.result.mode === 'strict'
        && 'input' in descriptor && typeof descriptor.input === 'function'
        && 'invoke' in descriptor && typeof descriptor.invoke === 'function';
}
function optional(parameter) {
    return parameter.source === 'json' && parameter.acceptsUndefined === true;
}
class NamedInput {
    parameters;
    strict;
    zod;
    schema;
    projection;
    constructor(parameters, strict, zod) {
        this.parameters = parameters;
        this.strict = strict;
        this.zod = zod;
    }
    codec(parameter) {
        return this.strict ? parameter.strictCodec : parameter.codec;
    }
    create = () => this.schema ??= this.zod.strictObject(Object.fromEntries(this.parameters.map((parameter) => {
        const value = this.codec(parameter).create();
        return [parameter.wire, optional(parameter) ? value.optional() : value.nonoptional()];
    })));
    get jsonSchema() { return this.project().jsonSchema; }
    get jsonSchemaError() { return this.project().jsonSchemaError; }
    project() {
        if (this.projection !== undefined)
            return this.projection;
        const unavailable = this.parameters.find(parameter => this.codec(parameter).jsonSchema === undefined);
        if (unavailable !== undefined) {
            return this.projection = { jsonSchemaError: this.codec(unavailable).jsonSchemaError ?? `No JSON Schema for parameter ${unavailable.wire}` };
        }
        return this.projection = {
            jsonSchema: {
                type: 'object',
                properties: Object.fromEntries(this.parameters.map(parameter => [parameter.wire, {
                        ...this.codec(parameter).jsonSchema,
                        ...(parameter.description === undefined ? {} : { description: parameter.description }),
                    }])),
                required: this.parameters.filter(parameter => !optional(parameter)).map(parameter => parameter.wire),
                additionalProperties: false,
            },
        };
    }
}
class ResultValue {
    spec;
    projection;
    constructor(spec) {
        this.spec = spec;
    }
    get mode() { return this.spec.mode; }
    get typeSymbol() { return this.spec.typeSymbol; }
    get create() { return this.spec.create; }
    get decode() { return this.spec.decode; }
    get encode() { return this.spec.encode; }
    get description() { return this.spec.description; }
    get jsonSchemaError() { return this.spec.jsonSchemaError; }
    get jsonSchema() {
        if (this.projection === undefined) {
            const schema = this.spec.jsonSchema;
            this.projection = { value: schema === undefined ? undefined : { ...schema, description: this.spec.description } };
        }
        return this.projection.value;
    }
}
//# sourceMappingURL=remote-info.js.map

    const requestSchema = () => zod.z.strictObject({
      text: zod.z.string(),
      sourceLanguage: zod.z.string(),
      targetLanguage: zod.z.string(),
      context: zod.z.array(zod.z.string()).optional(),
    });
    const textResultSchema = () => zod.z.strictObject({ text: zod.z.string() });
    const json = (type, properties, required) => ({ type, properties, required, additionalProperties: false });
    function parameter(name, schema, shape) {
      const codec = { mode: 'strict', typeSymbol: `dsh-translation#${name}`, create: schema, jsonSchema: shape };
      return { name, source: 'json', codec, strictCodec: codec };
    }
    const publicApiResult = { mode:'strict', typeSymbol:'dsh-translation#ApiSettings',
      create:()=>zod.z.strictObject({base:zod.z.string(),model:zod.z.string(),hasKey:zod.z.boolean(),backend:zod.z.string()}),
      jsonSchema:json('object',{base:{type:'string'},model:{type:'string'},hasKey:{type:'boolean'},backend:{type:'string'}},['base','model','hasKey','backend']) };
    const youdaoResult = { mode:'strict', typeSymbol:'dsh-translation#YoudaoStatus',
      create:()=>zod.z.strictObject({connected:zod.z.boolean(),phone:zod.z.string(),vip:zod.z.string(),source:zod.z.string(),clientRunning:zod.z.boolean(),error:zod.z.string()}),
      jsonSchema:json('object',{connected:{type:'boolean'},phone:{type:'string'},vip:{type:'string'},source:{type:'string'},clientRunning:{type:'boolean'},error:{type:'string'}},['connected','phone','vip','source','clientRunning','error']) };
    const youdaoSpeechResult = { mode:'strict', typeSymbol:'dsh-translation#YoudaoSpeech',
      create:()=>zod.z.strictObject({connected:zod.z.boolean(),remainTime:zod.z.number(),error:zod.z.string()}),
      jsonSchema:json('object',{connected:{type:'boolean'},remainTime:{type:'number'},error:{type:'string'}},['connected','remainTime','error']) };
    const youdaoLaunchResult = { mode:'strict', typeSymbol:'dsh-translation#YoudaoLaunch',
      create:()=>zod.z.strictObject({opened:zod.z.boolean(),alreadyRunning:zod.z.boolean()}),
      jsonSchema:json('object',{opened:{type:'boolean'},alreadyRunning:{type:'boolean'}},['opened','alreadyRunning']) };
    const meetingRemote = createTypertRemoteInfo({
      package: 'dsh-translation',
      methods: {
        ...Object.fromEntries(['glossary','saveGlossary','streamDevices','streamRuntime','streamSetupCancel','streamPrepare','streamStart','streamHeartbeat','streamPoll','streamStop','streamSwitch'].map(method => [`translator/${method}`,{
          service:'translatorController',invocation:{kind:'direct'},parameters:['streamDevices','glossary','streamRuntime','streamSetupCancel'].includes(method)?[]:[parameter('request',()=>zod.z.string(),{type:'string'})],
          result:{mode:'strict',typeSymbol:'dsh-translation#StreamWire',create:()=>zod.z.string(),jsonSchema:{type:'string'}}} ])),
        'translator/apiSettings': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result:publicApiResult },
        'translator/resetApiSettings': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result:publicApiResult },
        'translator/saveApiSettings': { service:'translatorController', invocation:{kind:'direct'},
          parameters:[parameter('request',()=>zod.z.strictObject({base:zod.z.string(),model:zod.z.string(),key:zod.z.string(),clear:zod.z.boolean(),backend:zod.z.string()}),
            json('object',{base:{type:'string'},model:{type:'string'},key:{type:'string'},clear:{type:'boolean'},backend:{type:'string'}},['base','model','key','clear','backend']))], result:publicApiResult },
        'translator/youdaoStatus': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result: youdaoResult },
        'translator/youdaoSpeech': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result: youdaoSpeechResult },
        'translator/youdaoConnect': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result: youdaoResult },
        'translator/youdaoDisconnect': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result: youdaoResult },
        'translator/youdaoOpenClient': { service:'translatorController', invocation:{kind:'direct'}, parameters:[], result: youdaoLaunchResult },
        'translator/youdaoConnectManual': { service:'translatorController', invocation:{kind:'direct'},
          parameters:[parameter('request',()=>zod.z.string(),{type:'string'})], result: youdaoResult },
        'translator/translate': {
          service: 'translatorController',
          invocation: { kind: 'direct' },
          parameters: [parameter('request', requestSchema, json('object', {
            text: { type: 'string' }, sourceLanguage: { type: 'string' }, targetLanguage: { type: 'string' },
            context: { type: 'array', items: { type: 'string' } },
          }, ['text', 'sourceLanguage', 'targetLanguage']))],
          cancellation: { parameter: 'signal' },
          result: { mode: 'strict', typeSymbol: 'dsh-translation#TranslationResult', create: textResultSchema, jsonSchema: json('object', { text: { type: 'string' } }, ['text']) },
        },
      },
    }, zod.z);

    /* ---------- icons ---------- */

    // Lucide Languages, via Iconify (ISC / MIT).
    function iconLanguages(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('path', { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', d: 'm5 8l6 6m-7 0l6-6l2-3M2 5h12M7 2h1m14 20l-5-10l-5 10m2-4h6' }));
    }
    function iconMic(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' }),
        h('path', { d: 'M19 10v2a7 7 0 0 1-14 0v-2' }),
        h('line', { x1: 12, y1: 19, x2: 12, y2: 22 }));
    }
    function iconStop(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor' },
        h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }));
    }
    function iconClose(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' },
        h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }), h('line', { x1: 6, y1: 6, x2: 18, y2: 18 }));
    }
    function iconSettings(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('circle', { cx: 12, cy: 12, r: 3 }),
        h('path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }));
    }
    function iconDownload(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
        h('polyline', { points: '7 10 12 15 17 10' }),
        h('line', { x1: 12, y1: 15, x2: 12, y2: 3 }));
    }
    function iconTrash(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('polyline', { points: '3 6 5 6 21 6' }),
        h('path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }));
    }
    function iconHistory(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }),
        h('path', { d: 'M3 3v5h5' }),
        h('path', { d: 'M12 7v5l4 2' }));
    }


    function streamPrefs(){try{return JSON.parse(localStorage.getItem('translator.stream.devices')||'{}')||{};}catch{return {};}}
    /* A row clock must never throw. Youdao finals used to arrive without `start`, and
       `row.start.toFixed(1)` blanked the entire panel instead of one timestamp. */
    const clockOf = (row) => {
      const value = Number(row?.start);
      if (!Number.isFinite(value) || value <= 0) return '--';
      return `${value.toFixed(1)}s`;
    };

    function captionCase(text) {
      // Preserve model punctuation, mixed case, and familiar acronyms. Never lowercase an isolated name/initialism.
      const shout = text === text.toUpperCase() && /[A-Z]{2,}\s+[A-Z]/.test(text);
      const normal = shout ? text.replace(/[A-Z]+/g,w=>/^(I|IT|API|CPU|USB|RIS|JST|MXR|AI|OK|USA|UK|VPN|DNS|SMTP)$/.test(w)?w:w.toLowerCase()) : text;
      return normal.replace(/(^\s*|[.!?]\s+)([a-z])/g,(_,prefix,c)=>prefix+c.toUpperCase()).replace(/\bi\b/g,'I');
    }
    function GlossaryForm({remote}) {
      const [rows,set]=useState(null),[message,status]=useState(''),[busy,lock]=useState(false),[paste,input]=useState(''),[query,search]=useState(''),[category,filter]=useState(''),[selected,select]=useState('');
      useEffect(()=>{let live=true;(async()=>{try{const r=await remote.translator.glossary();if(!r.ok)throw Error(r.error?.message||'读取失败');if(live)set(JSON.parse(r.value));}catch(e){if(live)status(e.message);}})();return()=>{live=false;};},[remote]);
      if(!rows)return h('p',{role:'status'},message||'正在读取词库…');
      const blank=name=>({name,category:category||'未分类',aliases:[],translation:'',favorite:false});
      const seen=new Set(rows.map(r=>r.name.toLowerCase())),fresh=[];let duplicates=0;for(const raw of paste.split(/\r?\n/)){const n=raw.trim().replace(/\s+/g,' ');if(!n)continue;if(seen.has(n.toLowerCase()))duplicates++;else{seen.add(n.toLowerCase());fresh.push(blank(n));}}
      const cats=[...new Set(rows.map(r=>r.category))].sort();const visible=rows.filter(r=>(!category||r.category===category)&&[r.name,r.translation,...r.aliases].join(' ').toLowerCase().includes(query.trim().toLowerCase()));const item=rows.find(r=>r.name===selected);
      const change=(patch)=>{set(rows.map(r=>r===item?{...r,...patch}:r));status('尚未保存');};
      async function save(){lock(true);try{const r=await remote.translator.saveGlossary(JSON.stringify(rows));if(!r.ok)throw Error(r.error?.message||'保存失败');set(JSON.parse(r.value));status('已保存，下次翻译即生效。');}catch(e){status(e.message);}finally{lock(false);}}
      const field=(label,value,fn)=>h('label',{className:'mt-field'},label,h('input',{value,onChange:e=>fn(e.target.value)}));
      return h('fieldset',{className:'mt-api-form mt-library',disabled:busy},h('legend',null,`会议词库 · ${rows.length} 条`),
        h('details',null,h('summary',null,'批量导入 / 添加'),h('label',{className:'mt-field'},'每行一个正式名称',h('textarea',{rows:4,value:paste,onChange:e=>input(e.target.value)})),h('button',{className:'mt-btn',disabled:!fresh.length,onClick:()=>{set([...rows,...fresh]);select(fresh[0].name);input('');status('已加入草稿，请保存');}},`加入 ${fresh.length} 条 · 跳过 ${duplicates} 条重复`)),
        h('div',{className:'mt-library-grid'},h('div',{className:'mt-library-editor'},h('strong',null,'查找术语'),field('搜索名称、别名或译法',query,search),h('label',{className:'mt-field'},'分类筛选',h('select',{value:category,onChange:e=>filter(e.target.value)},h('option',{value:''},'全部分类'),cats.map(c=>h('option',{key:c},c)))),
        h('label',{className:'mt-field'},`选择条目（${visible.length}）`,h('select',{value:selected,onChange:e=>select(e.target.value)},h('option',{value:''},'选择要编辑的术语'),visible.map(r=>h('option',{key:r.name,value:r.name},(r.favorite?'★ ':'')+r.name))))),
        item?h('div',{className:'mt-library-editor'},h('strong',null,item.name),field('分类',item.category,v=>change({category:v})),field('识别别名（以逗号分隔）',item.aliases.join(','),v=>change({aliases:v.split(/[,，]/)})),field('首选中文译法（留空保留英文）',item.translation,v=>change({translation:v})),h('label',null,h('input',{type:'checkbox',checked:item.favorite,onChange:e=>change({favorite:e.target.checked})}),' 常用提示词'),h('button',{className:'mt-btn',onClick:()=>{set(rows.filter(r=>r!==item));select('');status('已移除，请保存');}},'删除此条')):h('div',{className:'mt-library-editor'},h('strong',null,'编辑术语'),h('span',null,'选择一个条目，编辑它的分类、别名和译法。'))),
        h('footer',{className:'mt-library-footer'},h('button',{className:'mt-btn mt-primary',onClick:save,disabled:!!paste.trim()},'保存词库'),h('span',{role:'status'},message)));
    }
    const LANG_PAIRS = [
      ['en:zh-CN', '英文 → 中文'],
      ['zh:en', '中文 → 英文'],
      ['auto:zh-CN', '中英混合 / 粤语 → 中文'],
    ];
    // Youdao's realtime endpoint pins an `auto` source to zh-CHS, so 中英混合 → 中文 would be
    // zh-CHS → zh-CHS and come back with no translation at all. The direction's own source is the
    // only useful pair there, so the engine switch rewrites it instead of silently producing nothing.
    const langPairFor = (engine, langPair) => (engine === 'youdao' && langPair === 'auto:zh-CN' ? 'en:zh-CN' : langPair);
    // Local recognisers the user can pin. 'auto' keeps the old behaviour of following the
    // direction's source language; the rest override it, so a bilingual meeting can keep the
    // streaming model instead of SenseVoice, or force Cantonese without changing the direction.
    const MODELS = [
      ['auto', '自动（跟随翻译方向）'],
      ['zipformer', '中英双语流式（低延迟）'],
      ['english', '英文（Vosk + Whisper）'],
      ['sensevoice', '粤语 / 多语种（SenseVoice）'],
    ];
    const STREAM_MODEL_KEY = 'translator.stream.model';
    function streamModel() {
      try {
        const stored = localStorage.getItem(STREAM_MODEL_KEY);
        return MODELS.some(([key]) => key === stored) ? stored : 'auto';
      } catch { return 'auto'; }
    }
    const STREAM_LANG_KEY = 'translator.stream.lang';
    function streamLangPair() {
      try {
        const stored = localStorage.getItem(STREAM_LANG_KEY);
        return LANG_PAIRS.some(([key]) => key === stored) ? stored : 'en:zh-CN';
      } catch { return 'en:zh-CN'; }
    }
    const HISTORY_KEY = 'translator.history.v1';
    function readHistory() {
      try {
        const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
        return Array.isArray(list) ? list.filter(x => x && Array.isArray(x.rows) && x.rows.length) : [];
      } catch { return []; }
    }
    function writeHistory(list) {
      try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 8))); } catch {}
    }

    /* Host rejections arrive as { code, message, data }. Turn them into one actionable line and
       keep the stable code visible; the raw upstream body never reaches the UI (B5). */
    const ERROR_SUMMARY = {
      'text-too-long': (message, details) => `文本过长：${message || `单次翻译文本超出上限${details && details.maxLength ? `（${details.maxLength} 字）` : ''}`}`,
      'upstream-timeout': () => '翻译接口超时（30 秒内没有响应），请检查接口地址与网络后重试',
      'upstream-status': (message, details) => (details && Number.isFinite(details.status))
        ? `翻译接口返回 HTTP ${details.status}；请检查 API Key、模型 ID 与接口地址`
        : `${message || '翻译接口拒绝请求'}；请检查 API Key、模型 ID 与接口地址`,
      'upstream-body': () => '翻译接口返回了无法解析的内容，请确认模型支持对话补全（Chat Completions）',
      'upstream-network': () => '无法连接翻译接口（域名解析、TLS 或连接被拒绝），请检查接口地址与网络',
      'bad-request': message => message || '翻译请求格式不正确',
      'api-error': message => `${message || '翻译接口返回错误'}；请检查 API Key、模型 ID 与接口地址`,
      'invalid-response': message => message || '翻译接口没有返回文本',
      'translation-echo': () => '翻译接口把提示词回显成了译文，这一句已丢弃：请点「重试翻译」，或检查接口与模型是否支持对话补全',
      'yd-no-session': () => '有道账号还没有连接：请在翻译设置里点「读取有道登录状态」',
      'yd-auth': () => '有道登录状态已失效：请在翻译设置里重新读取有道登录状态',
      'yd-signature': () => '有道接口鉴权失败：请重新读取有道登录状态后再试',
      'yd-client-missing': () => '没有找到有道词典客户端：请先安装桌面版有道词典',
      'yd-client-launch': () => '无法启动有道词典客户端：请手动打开并登录后重试',
      'yd-input': message => message || '有道凭据不完整：请同时填写 Cookie 与 ydtoken',
      'yd-network': () => '无法连接有道服务：请检查网络或代理设置',
      'yd-upstream': message => message || '有道服务返回异常：请稍后重试',
      'yd-meeting': message => message || '有道会议模式不可用：已改用单句模式',
    };
    function serviceError(error) {
      const raw = error && typeof error === 'object' ? error : {};
      const code = typeof raw.code === 'string' ? raw.code.replace(/^translator\//, '') : '';
      const message = typeof raw.message === 'string' ? raw.message.trim() : '';
      const details = raw.details && typeof raw.details === 'object' ? raw.details : (raw.data && typeof raw.data === 'object' ? raw.data : null);
      const summary = (ERROR_SUMMARY[code] && ERROR_SUMMARY[code](message, details)) || message || '翻译请求失败';
      const wrapped = new Error(code ? `${summary} [${code}]` : summary);
      wrapped.code = code;
      return wrapped;
    }

    function createTranslatorStore() {
      const listeners = new Set();
      let remote;
      let disposed = false;

      const stream = {
        devices: [],
        devicesLoaded: false,
        mode: streamPrefs().mode || 'mic',
        mic: '',
        output: '',
        langPair: streamLangPair(),
        model: streamModel(),
        engine: (() => {
          try { return localStorage.getItem('translator.stream.engine') === 'youdao' ? 'youdao' : 'local'; } catch { return 'local'; }
        })(),
        runtime: {
          python: false,
          bilingual: false,
          sensevoice: false,
          english: false,
          setup: { status: 'idle', label: '', detail: '', error: '' },
        },
        speech: { connected: false, remainTime: 0, error: '' },
        phase: 'idle',
        notice: '',
        levels: {},
        rows: [],
        query: '',
        exportFmt: 'txt',
        previewing: false,
        folded: 0,
        history: readHistory(),
      };

      const text = {
        sourceLang: (() => {
          try { const v = localStorage.getItem('translator.text.source'); return TEXT_SOURCE_LANGS.some(([k]) => k === v) ? v : 'auto'; } catch { return 'auto'; }
        })(),
        targetLang: (() => {
          try { const v = localStorage.getItem('translator.text.target'); return TEXT_TARGET_LANGS.some(([k]) => k === v) ? v : 'zh-CN'; } catch { return 'zh-CN'; }
        })(),
        sourceText: '',
        translatedText: '',
        busy: false,
        error: '',
        backend: '',
        backendBusy: false,
        backendNotice: '',
        autoTranslate: (() => {
          try { return localStorage.getItem('translator.text.auto') !== '0'; } catch { return true; }
        })(),
        history: readTextHistory(),
      };

      let activeTab = (() => {
        try { const v = localStorage.getItem('translator.active-tab'); return v === 'meeting' ? 'meeting' : 'text'; } catch { return 'text'; }
      })();

      let sessionKey = '';
      let sessionStart = 0;
      // 双引擎 runs one capture worker per engine; every entry is one running session.
      let activeStreams = [];
      const streamPanes = () => stream.engine === 'dual' ? ['local', 'youdao'] : [stream.engine === 'youdao' ? 'youdao' : 'local'];
      // Set while a stop was rejected but the capture is still live; cleared on the next session.
      let stopFailure = '';
      const translations = { jobs: [], active: 0, inFlight: new Set() };
      let historyTimer = null;
      let textAbort = null;
      let textAutoTimer = null;
      let textComposing = false;
      let lastTextReq = { text: '', sourceLang: '', targetLang: '' };

      let snapshot = { activeTab, stream: { ...stream }, text: { ...text } };
      const emit = () => {
        snapshot = { activeTab, stream: { ...stream }, text: { ...text } };
        for (const l of listeners) l();
      };

      const rpc = async (name, ...args) => {
        if (!remote) throw Error('翻译服务尚未连接');
        const r = await remote.translator[name](...args);
        if (!r.ok) throw serviceError(r.error);
        return r.value;
      };

      const flushStreamHistory = () => {
        clearTimeout(historyTimer);
        historyTimer = null;
        if (stream.history.length) writeHistory(stream.history);
      };

      const syncStreamHistory = (immediate = false) => {
        const finals = stream.rows.filter(r => r.kind === 'final');
        if (!finals.length || !sessionKey) return;
        const entry = {
          id: sessionKey,
          // The entry keeps the session start, not the last patch time, so previews stay stable.
          at: sessionStart || Date.now(),
          preview: finals[0].text.slice(0, 60),
          count: finals.length,
          rows: finals.slice(-200),
        };
        stream.history = [entry, ...stream.history.filter(x => x.id !== entry.id)].slice(0, 8);
        if (immediate) {
          flushStreamHistory();
        } else if (!historyTimer) {
          historyTimer = setTimeout(flushStreamHistory, 2000);
        }
      };

      // Dropping rows at the 2000-row cap must also release their translation work, or jobs and
      // inFlight keep keys that can never render again (P1-3).
      const dropTranslations = (dropped) => {
        if (!dropped.length) return;
        const keys = new Set(dropped.map(r => r.key));
        translations.jobs = translations.jobs.filter(job => !keys.has(job.key));
        for (const key of keys) translations.inFlight.delete(key);
      };

      const patchRow = (key, delta) => {
        if (disposed) return;
        stream.rows = stream.rows.map(x => x.key === key ? { ...x, ...delta } : x);
        // No history write here: persistence happens on finals, stop, session switch, dispose (B1).
        emit();
      };

      const pumpTranslations = () => {
        while (!disposed && remote && translations.active < 2 && translations.jobs.length) {
          const row = translations.jobs.shift();
          translations.active++;
          translations.inFlight.add(row.key);
          patchRow(row.key, { failure: '' });
          const [sourceLanguage, targetLanguage] = stream.langPair.split(':');
          const all = stream.rows;
          const idx = all.findIndex(x => x.key === row.key);
          const context = (idx > 0 ? all.slice(0, idx) : all)
            .filter(x => x.kind === 'final' && (x.pane || 'local') === (row.pane || 'local') && x.source === row.source)
            .slice(-2)
            .map(x => x.dst ? JSON.stringify({ src: x.text.slice(0, 160), dst: x.dst.slice(0, 160) }) : x.text.slice(0, 160));
          void rpc('translate', { text: row.text, sourceLanguage, targetLanguage, context }, undefined)
            .then(r => patchRow(row.key, { dst: r.text }))
            .catch(e => {
              patchRow(row.key, { failure: e.message });
              // Also surface the classified reason in the status line when no recording is running (B5).
              if (!disposed && stream.phase === 'idle' && e && e.code) { stream.notice = e.message; emit(); }
            })
            .finally(() => { translations.inFlight.delete(row.key); translations.active--; pumpTranslations(); });
        }
      };

      const translateRow = (row) => {
        // Youdao finals arrive with their own translation; never send them back to the text backend.
        if (row.translation) { patchRow(row.key, { dst: row.translation }); return; }
        // A Youdao final without its own translation must not fall back to the
        // configured text backend: the user picked Youdao, and that fallback
        // would send the recognized text to a different endpoint with the
        // panel's (not Youdao's) language pair.
        if (row.pane === 'youdao') { patchRow(row.key, { failure: '有道未返回译文' }); return; }
        if (translations.jobs.some(j => j.key === row.key) || translations.inFlight.has(row.key)) return;
        if (translations.jobs.length >= 30) { patchRow(row.key, { failure: '翻译队列已满' }); return; }
        translations.jobs.push(row);
        pumpTranslations();
      };

      const refreshDevices = async () => {
        try {
          const d = JSON.parse(await rpc('streamDevices'));
          if (disposed) return;
          const p = streamPrefs();
          stream.devices = d;
          stream.devicesLoaded = true;
          // Ids shift when a device is plugged in (and older builds hashed the PortAudio index into
          // them), so a miss falls back to the remembered name before defaulting to whatever sorts
          // first: silently switching the meeting microphone is worse than a stale pick.
          const pickDevice = (source, savedId, savedName) => {
            const list = d.filter(x => x.source === source);
            return (savedId && list.find(x => x.id === savedId)?.id) || (savedName && list.find(x => x.name === savedName)?.id) || list[0]?.id || '';
          };
          if (stream.phase === 'recording' || stream.phase === 'starting') {
            // The worker is capturing a specific device; re-deriving the pick here would show a
            // different device than the one actually recording. Only flag a vanished one.
            if (stream.mode !== 'output' && !d.some(x => x.source === 'mic' && x.id === stream.mic)) stream.notice = '所选麦克风已断开，请重新选择';
            if (stream.mode !== 'mic' && !d.some(x => x.source === 'output' && x.id === stream.output)) stream.notice = '所选系统声音已断开，请重新选择';
          } else {
            stream.mic = pickDevice('mic', p.mic, p.micName);
            stream.output = pickDevice('output', p.output, p.outputName);
          }
          if (stream.phase === 'idle') stream.notice = '';
          emit();
        } catch (e) {
          if (!disposed) { stream.devicesLoaded = true; stream.notice = e.message; emit(); }
        }
      };

      const applyRuntime = (info) => {
        if (!info || typeof info !== 'object') return;
        const setup = info.setup && typeof info.setup === 'object' ? info.setup : stream.runtime.setup;
        stream.runtime = { ...stream.runtime, ...info, setup };
      };

      const refreshRuntime = async () => {
        const info = JSON.parse(await rpc('streamRuntime'));
        if (!disposed) {
          applyRuntime(info);
          emit();
        }
        return info;
      };

      // Poll the host-side installer until it finishes. The caller may abandon the wait
      // (for example by pressing Stop while starting); then the setup process is cancelled
      // so a cancelled recognition session never leaves an unexpected download behind.
      const waitForRuntime = async (sessions) => {
        while (!disposed) {
          if (sessions && (sessions.some(s => s.cancel) || !activeStreams.length)) {
            await rpc('streamSetupCancel').catch(() => {});
            return false;
          }
          const info = await refreshRuntime();
          const status = info?.setup?.status;
          if (status === 'running') {
            await new Promise(r => setTimeout(r, 900));
            continue;
          }
          if (status === 'error') throw new Error(info.setup.error || '运行环境准备失败');
          if (status === 'idle') {
            if (sessions?.some(s => s.cancel) || !activeStreams.length) return false;
            throw new Error('运行环境准备已取消');
          }
          if (status === 'done') {
            await refreshRuntime().catch(() => {});
            await refreshDevices();
            return true;
          }
          return true;
        }
        if (sessions?.some(s => s.setupWaiting)) {
          await rpc('streamSetupCancel').catch(() => {});
        }
        return false;
      };

      const ensureRuntime = async (request, sessions = null) => {
        const result = JSON.parse(await rpc('streamPrepare', JSON.stringify(request)));
        if (disposed) return false;
        if (result.setup) {
          applyRuntime({ ...stream.runtime, setup: result.setup });
          emit();
        }
        if (!result.needed) {
          await refreshRuntime().catch(() => {});
          return true;
        }
        return waitForRuntime(sessions);
      };

      const prepareRuntime = async () => {
        if (disposed || stream.phase !== 'idle') return;
        const engines = streamPanes();
        const [language] = langPairFor('local', stream.langPair).split(':');
        stream.notice = '正在检查运行环境…';
        emit();
        try {
          const ok = await ensureRuntime({ engines, language, model: stream.model, preview: false });
          if (!disposed && ok) stream.notice = '运行环境已准备完成';
        } catch (e) {
          if (!disposed) stream.notice = e?.message || '运行环境准备失败';
        } finally {
          if (!disposed) emit();
        }
      };
      const cancelRuntimeSetup = async () => {
        try {
          await rpc('streamSetupCancel');
        } finally {
          await refreshRuntime().catch(() => {});
          if (!disposed) emit();
        }
      };

      // Persist on every pick, not only on start: choosing a headset and closing the dialog used to
      // lose the choice, which reads as "my device is not there" the next time the picker opens.
      const saveStreamPrefs = () => {
        try {
          const nameOf = (src, id) => stream.devices.find(x => x.source === src && x.id === id)?.name || '';
          localStorage.setItem('translator.stream.devices', JSON.stringify({ mic: stream.mic, output: stream.output, mode: stream.mode, micName: nameOf('mic', stream.mic), outputName: nameOf('output', stream.output) }));
        } catch {}
      };

      // Mid-session reconfigure. The worker keeps the running session, its model and the utterance
      // numbering, so picking another headset mid-meeting only costs the switch itself; a language
      // change reloads the recognizer in place and keeps the transcript. Debounced because some
      // pickers emit a change for every intermediate value.
      let switchTimer = null;
      // Baseline per engine: devices reach both panes, the language/model only the local one.
      const pushed = { local: { mic: '', output: '', language: 'en', model: 'auto' }, youdao: { mic: '', output: '', language: '', model: '' } };
      const pushStreamConfig = () => {
        if (disposed || stream.phase !== 'recording') return;
        const mic = stream.mode === 'output' ? '' : stream.mic;
        const output = stream.mode === 'mic' ? '' : stream.output;
        // The local pane follows the direction's source; the Youdao pane keeps its own pinned pair,
        // exactly as each engine behaves on its own.
        const [language] = langPairFor('local', stream.langPair).split(':');
        const jobs = [];
        let modelSwap = false;
        for (const s of activeStreams) {
          if (!s.id) continue;
          const baseline = pushed[s.engine];
          // The Youdao socket pins its language at connect time, and a preview loads no model, so
          // in both cases only devices travel.
          const carriesLanguage = s.engine !== 'youdao' && !s.preview;
          const sameLanguage = !carriesLanguage || (language === baseline.language && stream.model === baseline.model);
          // The Youdao pane never keeps system audio: its socket carries one mono stream.
          const paneOutput = s.engine === 'youdao' && stream.mode === 'both' ? '' : output;
          if (mic === baseline.mic && paneOutput === baseline.output && sameLanguage) continue;
          if (carriesLanguage && !sameLanguage) modelSwap = true;
          Object.assign(baseline, { mic, output: paneOutput }, carriesLanguage ? { language, model: stream.model } : {});
          jobs.push({ id: s.id, mic, output: paneOutput, ...(carriesLanguage ? { language, model: stream.model } : {}) });
        }
        if (!jobs.length) return;
        if (modelSwap) { stream.notice = '正在切换识别模型…'; emit(); }
        clearTimeout(switchTimer);
        switchTimer = setTimeout(() => {
          if (disposed) return;
          for (const next of jobs) {
            void rpc('streamSwitch', JSON.stringify(next)).catch(e => {
              if (!disposed) { stream.notice = e?.message || '切换失败'; emit(); }
            });
          }
        }, 250);
      };

      // Pairing a headset or swapping a dongle mid-meeting adds or removes PortAudio devices, and
      // the picker used to keep showing the list it read at start-up. Firefox and the desktop shell
      // do not expose `mediaDevices`, so the listen is optional; the manual button still works.
      const mediaDevices = globalThis.navigator?.mediaDevices;
      const onDeviceChange = () => {
        if (!disposed && stream.phase === 'idle') void refreshDevices();
      };
      mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

      // One capture worker per engine. 双引擎 runs both against the same devices; each pane keeps
      // its own session id, utterance numbering and notice, so either pane can fail or be stopped
      // without taking the other one down.
      const runSession = async (s) => {
        const youdao = s.engine === 'youdao';
        const [language, targetLanguage] = (youdao ? langPairFor('youdao', stream.langPair) : stream.langPair).split(':');
        // Youdao's socket is mono and the worker forwards the microphone first, so in dual mode
        // with both sources its pane hears the microphone only; ask for what it will really get
        // instead of letting the worker silently drop the system audio.
        const micOnly = youdao && stream.mode === 'both';
        const mic = stream.mode === 'output' ? '' : stream.mic;
        const output = stream.mode === 'mic' || micOnly ? '' : stream.output;
        const pane = youdao ? 'youdao' : 'local';
        let warningText = '', warningTimer = null;
        try {
          s.id = await rpc('streamStart', JSON.stringify({ mic, output, saveAudio: false, preview: s.preview, language, model: stream.model, engine: s.engine, from: language, to: targetLanguage }));
          s.started = Boolean(s.id);
          if (s.cancel) {
            if (s.id) await rpc('streamStop', JSON.stringify({ id: s.id, reason: 'user' })).catch(() => {});
            return;
          }
          // What the worker is about to capture with, so the first switch knows the baseline.
          Object.assign(pushed[s.engine], { mic, output }, s.preview || youdao ? {} : { language, model: stream.model });
          s.beat = setInterval(() => {
            if (!s.beating) {
              s.beating = true;
              void rpc('streamHeartbeat', JSON.stringify({ id: s.id })).catch(() => {}).finally(() => { s.beating = false; });
            }
          }, 5000);
          let after = 0, failures = 0, lastLevelAt = 0;
          // Remaining Youdao minutes are metered per session; refresh the hint once a minute instead
          // of only when the engine is picked, so a long meeting warns before it is cut off.
          let lastSpeechAt = Date.now();
          while (!s.cancel) {
            let batch;
            try {
              batch = JSON.parse(await rpc('streamPoll', JSON.stringify({ id: s.id, after })));
              failures = 0;
            } catch (e) {
              if (++failures >= 10) throw e;
              await new Promise(r => setTimeout(r, 1500));
              continue;
            }
            if (s.cancel) break;
            let dirty = false;
            const now = Date.now();
            if (now - lastLevelAt >= 250 && (batch.levels?.mic !== stream.levels?.mic || batch.levels?.output !== stream.levels?.output)) {
              stream.levels = batch.levels;
              lastLevelAt = now;
              dirty = true;
            }
            for (const e of batch.events) {
              if (e.seq <= after) continue;
              after = e.seq;
              dirty = true;
              if (e.kind === 'ready') {
                stream.phase = 'recording';
                stream.notice = s.preview ? '试听电平中（未加载识别模型）'
                  : youdao ? '有道识别中 · 每句定稿需数秒'
                  : e.model === 'sensevoice' ? '粤语模型已加载 · 识别中'
                  : '模型已加载 · 识别中';
                // The pickers stay live while the model loads; a device chosen during that window
                // was not sent yet (no session id), so reconcile once the worker is running.
                pushStreamConfig();
              } else if (e.kind === 'error') {
                stream.notice = e.text;
              } else if (e.kind === 'warning') {
                // Warnings such as "uplink is slow, some audio dropped" are transient: the host has
                // no matching "recovered" event, so without an expiry the pill would stay red for
                // the rest of the session even after the network came back.
                stream.notice = e.text;
                warningText = e.text;
                clearTimeout(warningTimer);
                warningTimer = setTimeout(() => {
                  if (disposed || s.cancel || stream.notice !== warningText) return;
                  stream.notice = stream.phase === 'recording'
                    ? (youdao ? '有道识别中 · 每句定稿需数秒' : '模型已加载 · 识别中')
                    : warningText;
                  emit();
                }, 12000);
              } else if (['partial', 'correcting', 'final'].includes(e.kind)) {
                const row = { ...e, pane, text: e.canonical ? e.text : captionCase(e.text), key: `${s.id}:${e.source}:${e.utterance}` };
                const i = stream.rows.findIndex(x => x.key === row.key);
                if (i < 0) {
                  if (stream.rows.length >= 2000) {
                    const dropped = stream.rows.slice(0, stream.rows.length - 1999);
                    dropTranslations(dropped);
                    stream.folded += dropped.length;
                    stream.rows = [...stream.rows.slice(-1999), row];
                  } else {
                    stream.rows = [...stream.rows, row];
                  }
                } else if (stream.rows[i].kind !== 'final') {
                  stream.rows = stream.rows.map((x, j) => i === j ? row : x);
                }
                if (e.kind === 'final') {
                  syncStreamHistory();
                  translateRow(row);
                }
              }
            }
            if (youdao && now - lastSpeechAt >= 60000) {
              lastSpeechAt = now;
              void rpc('youdaoSpeech').then(v => {
                if (disposed || !v?.connected || v.remainTime === stream.speech.remainTime) return;
                stream.speech = v;
                emit();
              }).catch(() => {});
            }
            if (dirty) emit();
            if (batch.ended) break;
            await new Promise(r => setTimeout(r, 120));
          }
        } catch (e) {
          if (!disposed && !s.cancel) { stream.notice = `${pane === 'youdao' ? '有道' : '本地'}识别：${e.message}`; emit(); }
          if (s.id) await rpc('streamStop', JSON.stringify({ id: s.id, reason: 'poll-error' })).catch(() => {});
        } finally {
          clearInterval(s.beat);
          clearTimeout(warningTimer);
          s.cancel = true;
          // One write per session end, so the translations finished after the last final still land
          // in history without patching storage per translated row (B1).
          if (!s.preview && s.started) syncStreamHistory(true); else flushStreamHistory();
        }
      };

      const startStream = async (preview = false) => {
        if (activeStreams.length || disposed) return;
        // Reserve the sessions synchronously, before any await: the Youdao pre-check below is a
        // network round-trip, and without the reservation a second click would slip past the guard,
        // start a second stream whose failure clears the slot, and strand the first one with a
        // dead stop button and an open microphone (the loser must never own the slot).
        const engines = preview ? ['local'] : streamPanes();
        const sessions = engines.map(engine => ({ engine, id: '', cancel: false, beat: null, beating: false, preview, started: false, setupWaiting: false }));
        activeStreams = sessions;
        stream.previewing = preview;
        stream.phase = 'starting';
        stream.notice = preview ? '正在加载本地模型…'
          : stream.engine === 'youdao' ? '正在连接有道识别…' : '正在加载本地模型…';
        stopFailure = '';
        emit();
        try {
          // Youdao needs a live session; verifying it here keeps a doomed capture from starting.
          if (!preview && engines.includes('youdao')) {
            const speech = await rpc('youdaoSpeech').catch(e => ({ connected: false, remainTime: 0, error: e?.message || '' }));
            if (disposed || !activeStreams.length) return;
            if (!speech.connected) {
              for (const s of sessions) s.cancel = true;
              activeStreams = [];
              stream.phase = 'idle';
              stream.notice = speech.error || '有道账号还没有连接，请先在翻译设置里读取有道登录状态';
              return;
            }
            stream.speech = speech;
            if (stream.engine === 'youdao' && stream.mode === 'both') stream.mode = 'mic';
          }
          // First use installs the Python capture runtime and the selected model in the
          // background. This is deliberately before the transcript reset so a failed setup
          // leaves the current meeting intact.
          const [language] = langPairFor('local', stream.langPair).split(':');
          for (const s of sessions) s.setupWaiting = true;
          const ready = await ensureRuntime({ engines, language, model: stream.model, preview }, sessions);
          for (const s of sessions) s.setupWaiting = false;
          if (!ready || disposed || !activeStreams.length || sessions.some(s => s.cancel)) {
            for (const s of sessions) s.cancel = true;
            activeStreams = [];
            stream.phase = 'idle';
            stream.notice = '已取消 · 运行环境未准备';
            emit();
            return;
          }
          if (!preview) {
            stream.folded = 0;
            if (stream.rows.length) {
              syncStreamHistory(true);
              stream.rows = [];
              stream.query = '';
            }
            saveStreamPrefs();
            sessionKey = `mt:${Date.now()}`;
            sessionStart = Date.now();
          }
          await Promise.all(sessions.map(runSession));
        } catch (e) {
          if (!disposed) {
            for (const s of sessions) s.cancel = true;
            activeStreams = [];
            stream.phase = 'idle';
            stream.notice = e?.message || '运行环境准备失败';
            emit();
          }
        } finally {
          activeStreams = [];
          stream.previewing = false;
          if (!disposed) {
            stream.phase = 'idle';
            stream.levels = {};
            // Transient statuses must not survive the session: a stale "connecting/recognising"
            // line would keep claiming the microphone is live after the capture is gone.
            if (stopFailure) stream.notice = stopFailure;
            else if (['模型已加载 · 识别中', '粤语模型已加载 · 识别中', '试听电平中（未加载识别模型）', '正在本机识别', '试听中，不保存音频', '有道识别中 · 每句定稿需数秒', '正在连接有道识别…', '正在加载本地模型…', '正在加载本地模型并连接有道…'].includes(stream.notice)) {
              stream.notice = stream.engine === 'youdao' ? '已停止 · 有道连接已断开' : '已停止 · 模型已释放';
            }
            emit();
          }
        }
      };

      const stopStream = async () => {
        const all = activeStreams.slice();
        if (!all.length) return;
        const started = all.filter(s => s.id);
        if (!started.length) {
          if (all.some(s => s.setupWaiting)) {
            await rpc('streamSetupCancel').catch(() => {});
            await refreshRuntime().catch(() => {});
          }
          for (const s of all) s.cancel = true;
          activeStreams = [];
          stream.phase = 'idle';
          stream.levels = {};
          stream.previewing = false;
          stream.notice = '已取消';
          emit();
          return;
        }
        stream.phase = 'stopping';
        emit();
        try {
          await Promise.all(started.map(s => rpc('streamStop', JSON.stringify({ id: s.id }))));
        } catch (e) {
          // The capture is still running, so fall back to the live state: leaving `stopping` here
          // would disable both the stop and the start button until the panel is re-mounted.
          stopFailure = e.message || '停止失败';
          stream.notice = stopFailure;
          stream.phase = 'recording';
          emit();
        }
      };

      const runTextTranslate = async (textVal = text.sourceText, srcLang = text.sourceLang, dstLang = text.targetLang) => {
        clearTimeout(textAutoTimer);
        const trimmed = textVal.trim();
        if (!trimmed) {
          textAbort?.abort();
          text.translatedText = '';
          text.error = '';
          text.busy = false;
          lastTextReq = { text: '', sourceLang: srcLang, targetLang: dstLang };
          emit();
          return;
        }
        lastTextReq = { text: trimmed, sourceLang: srcLang, targetLang: dstLang };
        textAbort?.abort();
        const controller = new AbortController();
        textAbort = controller;
        text.busy = true;
        text.error = '';
        emit();
        try {
          if (!remote) throw new Error('翻译服务尚未连接');
          const r = await remote.translator.translate(
            { text: trimmed, sourceLanguage: srcLang, targetLanguage: dstLang },
            controller.signal,
          );
          if (controller.signal.aborted || disposed) return;
          if (!r.ok) throw serviceError(r.error);
          const dst = r.value.text;
          text.translatedText = dst;
          const entry = {
            id: `${Date.now()}`,
            at: Date.now(),
            src: trimmed,
            dst,
            sourceLang: srcLang,
            targetLang: dstLang,
          };
          text.history = [entry, ...text.history.filter(x => !(x.src === trimmed && x.sourceLang === srcLang && x.targetLang === dstLang))].slice(0, 20);
          writeTextHistory(text.history);
          emit();
        } catch (e) {
          if (!controller.signal.aborted && !disposed) {
            lastTextReq = { text: '', sourceLang: '', targetLang: '' };
            text.error = e?.message || String(e);
            emit();
          }
        } finally {
          if (textAbort === controller) {
            textAbort = null;
            if (!controller.signal.aborted && !disposed) {
              text.busy = false;
              emit();
            }
          }
        }
      };

      const scheduleAutoTranslate = () => {
        clearTimeout(textAutoTimer);
        const trimmed = text.sourceText.trim();
        if (!trimmed) {
          textAbort?.abort();
          text.translatedText = '';
          text.error = '';
          text.busy = false;
          lastTextReq = { text: '', sourceLang: '', targetLang: '' };
          return;
        }
        if (!text.autoTranslate || textComposing) return;
        if (lastTextReq.text === trimmed && lastTextReq.sourceLang === text.sourceLang && lastTextReq.targetLang === text.targetLang) return;
        const val = text.sourceText, srcL = text.sourceLang, dstL = text.targetLang;
        textAutoTimer = setTimeout(() => { void runTextTranslate(val, srcL, dstL); }, 650);
      };

      const youdaoHint = async () => {
        const status = await rpc('youdaoStatus').catch(() => null);
        return status && status.connected ? '' : '有道账号还没有连接，请到设置里读取登录状态。';
      };

      const loadBackend = async () => {
        try {
          const current = await rpc('apiSettings');
          if (disposed) return;
          text.backend = current.backend || 'custom';
          text.backendNotice = current.backend === 'youdao' ? await youdaoHint() : '';
          emit();
        } catch (e) {
          if (!disposed) { text.backendNotice = e?.message || '读取翻译后端失败'; emit(); }
        }
      };

      // The toolbar switch writes the same config the settings dialog uses, so the text tab, the
      // meeting tab and the dialog always agree on one backend instead of three private states.
      const setTextBackend = async (value) => {
        if (text.backend === value || text.backendBusy) return;
        const previous = text.backend;
        text.backend = value;
        text.backendBusy = true;
        text.backendNotice = '';
        emit();
        try {
          const current = await rpc('apiSettings');
          await rpc('saveApiSettings', { base: current.base, model: current.model, key: '', clear: false, backend: value });
          if (value === 'youdao') text.backendNotice = await youdaoHint();
        } catch (e) {
          text.backend = previous;
          text.backendNotice = `切换翻译后端失败：${e?.message || '未知错误'}`;
        } finally {
          text.backendBusy = false;
          if (!disposed) emit();
        }
      };

      // The settings dialog already saved this value to the same file, so adopting it must not write
      // again — it only keeps the toolbar selects and the dialog on one truth.
      const adoptBackend = (value) => {
        const next = value === 'youdao' ? 'youdao' : 'custom';
        if (text.backend === next) { emit(); return; }
        text.backend = next;
        text.backendNotice = '';
        emit();
        if (next === 'youdao') {
          void youdaoHint().then(hint => { if (!disposed && text.backend === 'youdao') { text.backendNotice = hint; emit(); } }).catch(() => {});
        }
      };

      // The settings dialog and the text tab keep separate copies of "is Youdao connected"; after a
      // successful connect the tab's banner must not keep claiming it is not.
      const refreshBackendHint = () => {
        if (text.backend !== 'youdao') return;
        void youdaoHint().then(hint => { if (!disposed && text.backend === 'youdao') { text.backendNotice = hint; emit(); } }).catch(() => {});
      };

      return {
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        getSnapshot() { return snapshot; },
        setRemote(nextRemote) {
          const prevRemote = remote;
          remote = nextRemote;
          if (remote) {
            // A pair persisted for the other engine must not survive into a Youdao session.
            const pair = langPairFor(stream.engine, stream.langPair);
            if (pair !== stream.langPair) {
              stream.langPair = pair;
              try { localStorage.setItem('translator.stream.lang', pair); } catch {}
            }
            if (!stream.devices.length) void refreshDevices();
            void refreshRuntime().catch(() => {});
            void loadBackend();
            if (stream.engine === 'youdao') void rpc('youdaoSpeech').then(speech => { if (!disposed) { stream.speech = speech; emit(); } }).catch(() => {});
          } else {
            const dropped = activeStreams.slice();
            if (dropped.length) {
              for (const s of dropped) {
                s.cancel = true;
                clearInterval(s.beat);
                if (s.id && prevRemote) {
                  void prevRemote.translator.streamStop(JSON.stringify({ id: s.id, reason: 'unmount' })).catch(() => {});
                }
              }
              activeStreams = [];
              stream.phase = 'idle';
              stream.levels = {};
              stream.previewing = false;
              stream.notice = '翻译服务已断开';
              emit();
            }
            translations.jobs = [];
          }
        },
        setActiveTab(tab) {
          activeTab = tab;
          try { localStorage.setItem('translator.active-tab', tab); } catch {}
          emit();
        },
        // Stream actions
        setStreamMode(mode) {
          // The Youdao realtime socket carries one mono stream, so 双路 would be dropped silently.
          if (mode === 'both' && stream.engine === 'youdao') {
            stream.mode = 'mic';
            stream.notice = '有道识别只支持单路，已切换为麦克风';
            saveStreamPrefs();
            pushStreamConfig();
            emit();
            return;
          }
          stream.mode = mode;
          saveStreamPrefs();
          pushStreamConfig();
          emit();
        },
        setStreamEngine(engine) {
          if (stream.phase !== 'idle') return;
          stream.engine = engine === 'youdao' ? 'youdao' : 'local';
          if (stream.engine === 'youdao' && stream.mode === 'both') stream.mode = 'mic';
          const pair = langPairFor(stream.engine, stream.langPair);
          const clamped = pair !== stream.langPair;
          if (clamped) {
            stream.langPair = pair;
            try { localStorage.setItem('translator.stream.lang', pair); } catch {}
          }
          try { localStorage.setItem('translator.stream.engine', stream.engine); } catch {}
          stream.notice = clamped ? '有道识别不支持中英混合自动检测，已切换为「英 → 中文」' : '';
          emit();
          if (stream.engine === 'youdao') void rpc('youdaoSpeech').then(speech => { if (!disposed) { stream.speech = speech; emit(); } }).catch(() => {});
        },
        refreshSpeech() {
          void rpc('youdaoSpeech').then(speech => {
            if (disposed) return;
            stream.speech = speech;
            // The stale "not connected" line would otherwise sit under a session that just connected.
            if (speech.connected && /有道账号还没有连接|有道未连接/.test(stream.notice)) stream.notice = '';
            emit();
          }).catch(() => {});
        },
        setStreamMic(mic) { stream.mic = mic; saveStreamPrefs(); pushStreamConfig(); emit(); },
        setStreamOutput(output) { stream.output = output; saveStreamPrefs(); pushStreamConfig(); emit(); },
        setStreamLangPair(langPair) {
          // Keep the stored pair usable for the current engine (see langPairFor).
          const pair = langPairFor(stream.engine, langPair);
          stream.langPair = pair;
          try { localStorage.setItem('translator.stream.lang', pair); } catch {}
          if (pair !== langPair) stream.notice = '有道识别不支持中英混合自动检测，已切换为「英 → 中文」';
          pushStreamConfig();
          emit();
        },
        setStreamModel(model) {
          stream.model = model;
          try { localStorage.setItem(STREAM_MODEL_KEY, model); } catch {}
          // Mid-recording the worker rebuilds the recogniser in place; idle it just rides along
          // with the next streamStart.
          pushStreamConfig();
          emit();
        },
        setStreamQuery(query) { stream.query = query; emit(); },
        setStreamExportFmt(exportFmt) { stream.exportFmt = exportFmt; emit(); },
        setStreamNotice(notice) { stream.notice = notice; emit(); },
        clearStreamRows() {
          // Clearing mid-recording archives the current segment and rotates the session key, so the
          // next finals start a new history entry instead of overwriting the archived one (B3).
          if (activeStreams.some(s => !s.preview)) {
            syncStreamHistory(true);
            sessionKey = `mt:${Date.now()}`;
            sessionStart = Date.now();
          } else {
            sessionKey = '';
            sessionStart = 0;
          }
          stream.folded = 0;
          stream.rows = [];
          stream.query = '';
          emit();
        },
        viewStreamHistory(item) {
          sessionKey = item.id;
          sessionStart = Number.isFinite(item.at) ? item.at : 0;
          stream.folded = 0;
          stream.rows = item.rows;
          emit();
        },
        refreshDevices,
        refreshRuntime,
        prepareRuntime,
        cancelRuntimeSetup,
        startStream,
        stopStream,
        translateRow,
        setTextBackend,
        adoptBackend,
        refreshBackendHint,
        // Text translator actions
        setSourceText(val) { text.sourceText = val; scheduleAutoTranslate(); emit(); },
        setTextComposing(composing) {
          textComposing = composing;
          if (composing) clearTimeout(textAutoTimer);
          else scheduleAutoTranslate();
        },
        changeSourceLang(next) {
          text.sourceLang = next;
          if (next !== 'auto' && next === text.targetLang) text.targetLang = next === 'zh-CN' ? 'en' : 'zh-CN';
          try {
            localStorage.setItem('translator.text.source', text.sourceLang);
            localStorage.setItem('translator.text.target', text.targetLang);
          } catch {}
          scheduleAutoTranslate();
          emit();
        },
        changeTargetLang(next) {
          text.targetLang = next;
          if (text.sourceLang !== 'auto' && next === text.sourceLang) text.sourceLang = next === 'zh-CN' ? 'en' : 'zh-CN';
          try {
            localStorage.setItem('translator.text.source', text.sourceLang);
            localStorage.setItem('translator.text.target', text.targetLang);
          } catch {}
          scheduleAutoTranslate();
          emit();
        },
        setAutoTranslate(val) {
          text.autoTranslate = val;
          try { localStorage.setItem('translator.text.auto', val ? '1' : '0'); } catch {}
          scheduleAutoTranslate();
          emit();
        },
        swapTextLangs() {
          if (text.sourceLang === 'auto') return;
          const nextSource = text.targetLang;
          const nextTarget = text.sourceLang;
          text.sourceLang = nextSource;
          text.targetLang = nextTarget;
          try {
            localStorage.setItem('translator.text.source', nextSource);
            localStorage.setItem('translator.text.target', nextTarget);
          } catch {}
          if (text.translatedText && !text.busy) {
            lastTextReq = { text: text.translatedText.trim(), sourceLang: nextSource, targetLang: nextTarget };
            const prevSrc = text.sourceText;
            text.sourceText = text.translatedText;
            text.translatedText = prevSrc;
            text.error = '';
          } else {
            scheduleAutoTranslate();
          }
          emit();
        },
        clearTextAll() {
          clearTimeout(textAutoTimer);
          textAbort?.abort();
          lastTextReq = { text: '', sourceLang: '', targetLang: '' };
          text.busy = false;
          text.sourceText = '';
          text.translatedText = '';
          text.error = '';
          emit();
        },
        runTextTranslate,
        restoreTextHistory(item) {
          clearTimeout(textAutoTimer);
          lastTextReq = { text: item.src.trim(), sourceLang: item.sourceLang, targetLang: item.targetLang };
          text.sourceLang = item.sourceLang;
          text.targetLang = item.targetLang;
          text.sourceText = item.src;
          text.translatedText = item.dst;
          text.error = '';
          emit();
        },
        clearTextHistory() {
          text.history = [];
          writeTextHistory([]);
          emit();
        },
        dispose() {
          disposed = true;
          mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
          const all = activeStreams.slice();
          const r = remote;
          if (all.some(s => s.setupWaiting) && r) {
            void r.translator.streamSetupCancel().catch(() => {});
          }
          // Last write of the session, so translations finished after the final still persist (B1).
          if (all.some(s => !s.preview && s.started) && sessionKey) syncStreamHistory(true); else flushStreamHistory();
          clearTimeout(switchTimer);
          clearTimeout(historyTimer);
          clearTimeout(textAutoTimer);
          textAbort?.abort();
          for (const s of all) {
            s.cancel = true;
            clearInterval(s.beat);
            if (s.id && r) void r.translator.streamStop(JSON.stringify({ id: s.id, reason: 'dispose' })).catch(() => {});
          }
          activeStreams = [];
          translations.jobs = [];
          listeners.clear();
        },
      };
    }

    // Rows rendered at once before the user asks for earlier ones (P1-3). Search bypasses the window
    // so a match never hides just because it scrolled out of the rendered slice.
    const ROW_WINDOW = 300;

    const TranscriptEntry = React.memo(function TranscriptEntry({ row, english, onRetry }) {
      // Whisper 校正只跑英文路径；中英双语定稿直接落最终结果，不能标成「已校正」（P1-1）。
      // A Youdao final already carries its own translation and never went through Whisper,
      // so it must not be labelled 已校正 just because the pair is English → Chinese.
      const stageLabel = row.kind === 'final'
        ? (row.translation || row.fallback || !english ? '定稿' : '已校正')
        : row.kind === 'correcting' ? '校正中' : '实时草稿';
      return h('article', { className: 'mt-entry', 'data-stage': row.kind },
        h('div', { className: 'mt-entry-meta' },
          h('span', { className: 'mt-badge' }, row.source === 'mic' ? '我的麦克风' : '系统声音'),
          h('span', null, clockOf(row)),
          h('span', { className: 'mt-badge' }, stageLabel)),
        h('div', { className: 'mt-entry-src' }, row.text),
        row.dst && h('div', { className: 'mt-entry-dst' }, row.dst),
        row.failure && h('div', { className: 'mt-entry-error', role: 'status' },
          h('span', null, row.failure),
          h('button', { className: 'mt-btn', title: row.failure, onClick: () => onRetry(row) }, '重试翻译')));
    });

    function PythonRequirement({runtime, onPrepare, onCancel, busy}) {
      const setup = runtime?.setup || {};
      const running = setup.status === 'running';
      const message = running
        ? (setup.detail || '正在准备运行环境…')
        : setup.status === 'error'
          ? setup.error
          : !runtime?.python
            ? '首次开始识别时会自动准备运行环境（需要 Python 3.11–3.14 64 位和网络）；也可以现在开始准备。'
            : '识别运行环境已就绪；切换到未安装的模型时会自动下载。';
      const showAction = onPrepare && !running && (!runtime?.python || setup.status === 'error');
      return h('div', { className: 'mt-runtime-note', role: 'status', 'aria-live': 'polite' },
        h('strong', null, '运行环境'),
        h('span', null, message),
        running && onCancel && h('button', {
          type: 'button',
          className: 'mt-runtime-action',
          onClick: onCancel,
        }, '取消准备'),
        showAction && h('button', {
          type: 'button',
          className: 'mt-runtime-action',
          disabled: busy,
          onClick: onPrepare,
        }, setup.status === 'error' ? '重试准备' : '立即准备'));
    }

    function StreamPanel({remote, store, openSettingsRef, dialogHost}) {
      const { stream, text: textState } = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      const { devices, devicesLoaded, mode, mic, output, langPair, model, engine, speech, phase, notice, levels, rows, query, exportFmt, previewing, history, folded, runtime } = stream;
      const english = langPair.startsWith('en:');
      function exportText(){const text=formatTranscript(rows, exportFmt);const ext=exportFmt==='md'?'md':exportFmt==='srt'?'srt':'txt';const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`meeting-transcript.${ext}`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
      const settingsDialog=useRef(null), historyDialog=useRef(null), list=useRef(null), following=useRef(true);
      const [settingsTab,setSettingsTab]=useState('audio');
      // Bumped on every open of the 翻译接口 tab so the dialog re-reads the config instead of
      // rendering the copy it loaded at mount (the toolbar may have switched the backend since).
      const [apiEpoch,bumpApiEpoch]=useState(0);
      // Re-read the endpoint settings every time that tab is shown. The file can change outside the
      // dialog, and a damaged file has to land on the recovery path instead of a stale form, so the
      // banner is not enough: the read itself is retried (this is what `epoch` is for).
      const selectTab=useCallback(id=>{if(id==='api')bumpApiEpoch(n=>n+1);setSettingsTab(id);},[]);
      const tabsId=React.useId();
      const [windowCount,setWindowCount]=useState(ROW_WINDOW);
      const growAnchor=useRef(null);
      // While the user reads older rows we stop sliding the window, otherwise each new final would
      // shift the rendered slice and make the visible text jump.
      const frozenStart=useRef(0);
      React.useLayoutEffect(()=>{const el=list.current;if(!el)return;const anchor=growAnchor.current;if(anchor){growAnchor.current=null;el.scrollTop+=el.scrollHeight-anchor.prevHeight;return;}if(following.current)el.scrollTop=el.scrollHeight;},[rows,windowCount]);
      const [copied, setCopied] = useState(false);
      const copyTimer = useRef(null);
      useEffect(() => () => clearTimeout(copyTimer.current), []);
      // `live` marks a control the running worker can re-apply without a restart: devices and the
      // recognition language are switched inside the session, so they stay usable while recording.
      const pick=(name,v,set,items,live=false)=>h('label',{className:'mt-field'},name,h('select',{value:v,disabled:!live&&phase!=='idle',onChange:e=>set(e.target.value)},items.map(([id,label])=>h('option',{key:id,value:id},label))));
      const unavailable=(mode!=='output'&&!mic)||(mode!=='mic'&&!output);
      const hasFinal = rows.some(r => r.kind === 'final');
      const failedRows = rows.filter(r => r.failure);
      const retryAllFailed = () => { for (const r of failedRows) store.translateRow(r); };
      const needle = query.trim().toLowerCase();
      const visibleRows = needle ? rows.filter(r => r.text.toLowerCase().includes(needle) || (r.dst || '').toLowerCase().includes(needle)) : rows;
      // 搜索时整段渲染（匹配项少且必须全可见）；否则只渲染尾部窗口，向上按需加载（P1-3）。
      const tailStart = Math.max(0, visibleRows.length - windowCount);
      if (following.current) frozenStart.current = tailStart;
      const windowStart = needle ? 0 : Math.min(frozenStart.current, tailStart);
      const windowedRows = windowStart > 0 ? visibleRows.slice(windowStart) : visibleRows;
      const loadEarlier = () => {
        const el = list.current;
        growAnchor.current = { prevHeight: el ? el.scrollHeight : 0 };
        following.current = false;
        frozenStart.current = Math.max(0, frozenStart.current - ROW_WINDOW);
        setWindowCount(count => count + ROW_WINDOW);
      };
      // A pinned model that fights the direction is allowed but almost always a mistake: English
      // audio read by the bilingual model, or Mandarin read by the English-only chain.
      const modelHint = engine === 'youdao' ? ''
        : model === 'english' && !langPair.startsWith('en:') ? '英文模型按英文识别，建议把翻译方向设为「英文 → 中文」。'
        : (model === 'zipformer' || model === 'sensevoice') && langPair.startsWith('en:') ? '该模型不是英文专用链路，纯英文会议建议选「英文（Vosk + Whisper）」。'
        : model === 'sensevoice' ? '粤语模型靠停顿断句（约 0.55 秒算一句），延迟略高于流式模型，但粤英混说最准。'
        : '';
      const tabIds = ['audio', 'terms', 'api'];
      const modeNames = { mic: '我的麦克风', output: '系统声音', both: '同时监听' };
      const deviceLabel = (src, id) => devices.find(d => d.source === src && d.id === id)?.name || '未检测到设备';
      const activeSourceSummary = mode === 'both'
        ? `${deviceLabel('mic', mic)} + ${deviceLabel('output', output)}`
        : deviceLabel(mode, mode === 'mic' ? mic : output);
      const deviceSelect = (k) => {
        const items = devices.filter(x => x.source === k);
        const value = k === 'mic' ? mic : output;
        const options = items.map(x => h('option', { key: x.id, value: x.id }, x.name));
        if (!items.length) options.unshift(h('option', { key: '', value: '' }, '未检测到设备'));
        else if (!items.some(x => x.id === value)) options.unshift(h('option', { key: '', value: '' }, '选择设备'));
        return h('select', {
          'aria-label': k === 'mic' ? '我的麦克风设备' : '系统声音设备',
          title: '选择音频设备',
          value: value || '',
          disabled: phase === 'starting' || phase === 'stopping' || !items.length,
          onChange: e => k === 'mic' ? store.setStreamMic(e.target.value) : store.setStreamOutput(e.target.value),
        }, options);
      };
      const openSettings = useCallback((tab) => {
        selectTab(tab);
        // Re-read the device list every time the picker opens: a headset paired after start-up
        // is exactly what people come here to select, and the list read at mount can be hours old.
        void store.refreshDevices();
        settingsDialog.current?.showModal();
      }, [selectTab, store]);
      useEffect(() => {
        if (openSettingsRef) openSettingsRef.current = openSettings;
      }, [openSettingsRef, openSettings]);
      const copyText = async () => {
        const text = rows.filter(r => r.kind === 'final').map(r => `[${clockOf(r)} ${r.source === 'mic' ? '我的麦克风' : '系统声音'}] ${r.text}${r.dst ? `\n${r.dst}` : ''}`).join('\n\n');
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          clearTimeout(copyTimer.current);
          copyTimer.current = setTimeout(() => setCopied(false), 1800);
        } catch (e) { store.setStreamNotice(e?.message || '复制失败'); }
      };
      const setupRunning = runtime?.setup?.status === 'running';
      const consoleState = setupRunning
        ? (runtime.setup.detail || '正在准备运行环境')
        : phase === 'recording'
        ? (previewing ? '正在试听电平' : engine === 'youdao' ? '有道识别中' : engine === 'dual' ? '双引擎识别中' : '本地识别中')
        : phase === 'starting'
        ? (previewing ? '正在加载模型' : engine === 'youdao' ? '正在连接有道' : '正在加载模型')
        : phase === 'stopping'
        ? '正在定稿'
        : !devicesLoaded ? '正在检查音频设备'
        : unavailable ? '未检测到可用音频设备'
        : engine === 'youdao' && !speech.connected ? '有道识别未连接'
        : '准备就绪';
      const importantNotice = !setupRunning && stream.notice && !['已停止 · 模型已释放', '已停止 · 有道连接已断开', '已取消 · 模型未加载', '已取消'].includes(stream.notice) ? stream.notice : '';
      const dialogEl = h('dialog',{className:'mt-dialog mt-device-dialog',ref:settingsDialog,'aria-label':'翻译设置',onCancel:()=>{if(previewing&&(phase==='recording'||phase==='starting'))void store.stopStream();},onClose:()=>{if(previewing&&(phase==='recording'||phase==='starting'))void store.stopStream();store.refreshSpeech();store.refreshBackendHint();}},
          h('header',{className:'mt-header'},h('strong',null,'翻译设置'),h('span',{className:'mt-spacer'}),h('button',{type:'button',className:'mt-btn mt-quiet',onClick:()=>settingsDialog.current.close()},'完成')),
          h('div',{className:'mt-settings-tabs',role:'tablist','aria-label':'设置分类'},[['audio','音频设备'],['terms','术语词库'],['api','翻译接口']].map(([id,label])=>h('button',{key:id,id:`${tabsId}-${id}`,type:'button',role:'tab','aria-controls':`${tabsId}-${id}-panel`,'aria-selected':settingsTab===id,tabIndex:settingsTab===id?0:-1,onClick:()=>selectTab(id),onKeyDown:e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const idx=tabIds.indexOf(id);const next=e.key==='Home'?tabIds[0]:e.key==='End'?tabIds[tabIds.length-1]:tabIds[(idx+(e.key==='ArrowRight'?1:tabIds.length-1))%tabIds.length];selectTab(next);e.currentTarget.ownerDocument.getElementById(`${tabsId}-${next}`)?.focus();}},label))),
          h('section',{role:'tabpanel',id:`${tabsId}-audio-panel`,'aria-labelledby':`${tabsId}-audio`,hidden:settingsTab!=='audio'},
        h('div',{className:'mt-source'},h('div',{className:'mt-source-grid'},
          h('label',{className:'mt-field'},'识别模型',h('select',{'aria-label':'识别模型',title:engine==='youdao'?'有道识别使用云端模型，本地模型不可选':phase==='recording'?'录制中可切换：模型会在当前会话内热切换，译文从下一句起生效':'选择本机使用哪个识别模型；「自动」跟随翻译方向',disabled:engine==='youdao'||phase==='starting'||phase==='stopping',value:model,onChange:e=>store.setStreamModel(e.target.value)},MODELS.map(([v,l])=>h('option',{key:v,value:v},l)))),
          pick('声音来源',mode,store.setStreamMode,[['mic','我的麦克风'],['output','系统声音'],['both','同时监听']],true)),
          modelHint && h('small',null,modelHint),
          ...['mic','output'].filter(k=>mode==='both'||mode===k).map(k=>h('div',{key:k},pick(k==='mic'?'我的麦克风':'系统声音',k==='mic'?mic:output,k==='mic'?store.setStreamMic:store.setStreamOutput,devices.filter(x=>x.source===k).map(x=>[x.id,x.name]),true),h('meter',{'aria-label':`${modeNames[k]}音量`,min:0,max:1,value:Math.min(1,(levels[k]||0)*4)}))),
          h('small',null,'语音在本机识别，定稿文本会发往翻译接口。双路建议佩戴耳机。')),
          h('div',{className:'mt-status'},h('button',{type:'button',className:'mt-btn',onClick:store.refreshDevices},'刷新设备'),h('button',{type:'button',className:'mt-btn',title:engine==='youdao'?'有道识别不支持试听电平':undefined,disabled:phase==='idle'?(unavailable||engine==='youdao'):(!previewing||phase==='stopping'),onClick:()=>phase==='idle'?store.startStream(true):store.stopStream()},phase!=='idle'&&previewing?(phase==='starting'?'取消试听':'停止试听'):'试听电平'))),
          h('section',{role:'tabpanel',id:`${tabsId}-terms-panel`,'aria-labelledby':`${tabsId}-terms`,hidden:settingsTab!=='terms'},h(GlossaryForm,{remote})),
          h('section',{role:'tabpanel',id:`${tabsId}-api-panel`,'aria-labelledby':`${tabsId}-api`,hidden:settingsTab!=='api'},h(ApiForm,{remote,store,epoch:apiEpoch})),
          h(PythonRequirement, { runtime, onPrepare: () => void store.prepareRuntime(), onCancel: () => void store.cancelRuntimeSetup(), busy: phase !== 'idle' || setupRunning }));
      const historyDialogEl = h('dialog', { className: 'mt-dialog mt-history-dialog', ref: historyDialog, 'aria-label': '最近会议记录' },
        h('header', { className: 'mt-header' },
          h('strong', null, '最近会议记录'),
          h('span', { className: 'mt-spacer' }),
          h('button', { type: 'button', className: 'mt-btn mt-quiet', onClick: () => historyDialog.current?.close() }, '完成')),
        h('div', { className: 'mt-meeting-history' },
          !history.length
            ? h('p', { className: 'mt-empty' }, '暂无会议记录')
            : history.map(item => h('article', { key: item.id, className: 'mt-meeting-history-item' },
                h('div', { className: 'mt-meeting-history-meta' },
                  h('strong', null, new Date(item.at).toLocaleTimeString()),
                  h('span', null, `${item.count} 条`)),
                h('p', { title: item.preview }, item.preview || '（无预览）'),
                h('button', {
                  type: 'button',
                  className: 'mt-btn',
                  onClick: () => {
                    historyDialog.current?.close();
                    store.viewStreamHistory(item);
                  },
                }, '查看')))));
      return h('div', { className: 'mt-meeting-stage' },
        dialogHost ? createPortal(h(React.Fragment, null, dialogEl, historyDialogEl), dialogHost) : h(React.Fragment, null, dialogEl, historyDialogEl),
        h('div', { className: 'mt-stage-inner mt-meeting-inner' },
          h('div', { className: 'mt-page-head' },
            h('h1', null, '会议翻译'),
            h('p', null, '实时识别语音并翻译，定稿后支持搜索、复制与导出。')),
          h('section', { className: 'mt-console', 'aria-label': '会议识别控制' },
            h('div', { className: 'mt-console-main' },
              phase==='idle'
                ? h('button', { className: 'mt-btn mt-primary mt-start-btn', disabled: unavailable || setupRunning, onClick: () => store.startStream(false) }, iconMic(16), setupRunning ? '正在准备运行环境…' : '开始实时识别')
                : h('button', { className: 'mt-btn mt-primary mt-start-btn', disabled: phase === 'stopping', onClick: store.stopStream }, iconStop(15), phase === 'stopping' ? '正在定稿…' : phase === 'starting' ? (setupRunning ? '取消准备' : stream.engine === 'youdao' ? '取消连接' : '取消加载') : '停止识别'),
              h('div', { className: 'mt-console-readout' },
                h('strong', { className: 'mt-console-state' }, importantNotice || consoleState),
                h('span', { className: 'mt-console-source', title: activeSourceSummary }, activeSourceSummary)),
              h('div', { className: 'mt-console-actions' },
                failedRows.length > 0 && h('button', { className: 'mt-btn', onClick: retryAllFailed }, `重试失败 (${failedRows.length})`),
                hasFinal && h('button', { className: 'mt-btn mt-quiet', disabled: !hasFinal, onClick: () => void copyText() }, copied ? '已复制' : '复制全文'),
                hasFinal && h('select', { 'aria-label': '导出格式', value: exportFmt, disabled: !hasFinal, onChange: e => store.setStreamExportFmt(e.target.value) }, [['txt', 'TXT'], ['md', 'Markdown'], ['srt', 'SRT']].map(([v, l]) => h('option', { key: v, value: v }, l))),
                hasFinal && h('button', { className: 'mt-btn', disabled: !hasFinal, onClick: exportText }, iconDownload(14), '导出定稿'),
                rows.length > 0 && h('button', { className: 'mt-btn mt-quiet', disabled: phase !== 'idle', onClick: store.clearStreamRows }, iconTrash(14), '清空'))),
            h('div', { className: 'mt-console-controls' },
              h('div', { className: 'mt-control-group' },
                h('div', { className: 'mt-seg', role: 'group', 'aria-label': '声音来源' }, [['mic', '麦克风'], ['output', '系统声音'], ['both', '双路']].map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': mode === id, title: id === 'both' && engine === 'youdao' ? '有道识别只支持一路音源' : undefined, disabled: phase === 'starting' || phase === 'stopping' || (id === 'both' && engine === 'youdao'), onClick: () => store.setStreamMode(id) }, label))),
                ...['mic', 'output'].filter(k => mode === 'both' || mode === k).map(k => h('label', { key: k, className: 'mt-inline-select' },
                  h('span', null, mode === 'both' ? (k === 'mic' ? '麦克风' : '系统') : '设备'),
                  deviceSelect(k))),
                h('select', { className: 'mt-engine-select', 'aria-label': '识别引擎', title: phase !== 'idle' ? '录制中不可切换识别引擎：本地与有道使用不同的采集通道，需要重启会话' : '本地识别完全离线；有道识别复用有道词典的登录态', disabled: phase !== 'idle', value: engine, onChange: e => store.setStreamEngine(e.target.value) }, h('option', { value: 'local' }, '本地识别'), h('option', { value: 'youdao' }, '有道识别')),
                engine === 'youdao' && !speech.connected && h('button', { type: 'button', className: 'mt-engine-note', title: '点击重新检查有道登录状态', 'aria-label': '有道识别未连接，点击重新检查登录状态', onClick: () => store.refreshSpeech() }, '有道未连接'),
                engine === 'youdao' && speech.connected && speech.remainTime > 0 && speech.remainTime < 3600 && h('span', { className: 'mt-engine-note', title: '有道识别的剩余可用时长（来自有道词典账号）' }, `有道可用 ${Math.max(1, Math.round(speech.remainTime / 60))} 分钟`),
                h('select', { 'aria-label': '翻译方向', disabled: phase === 'starting' || phase === 'stopping' || (phase === 'recording' && engine === 'youdao'), title: phase === 'recording' ? (engine === 'youdao' ? '有道识别在连接时固定语言，录制中不可切换' : '录制中可切换：识别模型会热切换，译文从下一句起生效') : undefined, value: langPair, onChange: e => store.setStreamLangPair(e.target.value) }, LANG_PAIRS.map(([v, l]) => h('option', { key: v, value: v, disabled: engine === 'youdao' && v === 'auto:zh-CN' }, l))),
                h('select', { className: 'mt-backend-select', 'aria-label': '会议翻译接口', title: engine === 'youdao' ? '有道识别自带译文，不调用独立翻译接口' : '定稿文本发往哪个后端翻译，与设置面板共用同一份配置', value: textState.backend || 'custom', disabled: engine === 'youdao' || textState.backendBusy || !textState.backend, onChange: e => void store.setTextBackend(e.target.value) }, h('option', { value: 'custom' }, '自建接口'), h('option', { value: 'youdao' }, '有道翻译')),
                phase === 'recording' && ['mic', 'output'].filter(k => mode === 'both' || mode === k).map(k => h('meter', { key: k, className: 'mt-meter-mini', 'aria-label': `${modeNames[k]}音量`, min: 0, max: 1, value: Math.min(1, (levels[k] || 0) * 4) }))),
              h('div', { className: 'mt-control-group mt-control-end' },
                history.length > 0 && h('button', { type: 'button', className: 'mt-btn mt-quiet', onClick: () => historyDialog.current?.showModal() }, iconHistory(14), `最近会议 (${history.length})`),
                h('button', { type: 'button', className: 'mt-btn mt-quiet', onClick: () => openSettings('audio') }, iconSettings(14), '音频设备'))),
          textState.backendNotice && h('p', { className: 'mt-backend-note', role: 'status' }, textState.backendNotice),
          h('div', { className: 'mt-runtime-hint' },
            h('span', null, setupRunning
              ? (runtime.setup.detail || '正在准备运行环境…')
              : runtime?.setup?.status === 'error'
                ? runtime.setup.error
                : !runtime?.python
                  ? '首次开始识别时会自动准备运行环境（需要 Python 3.11–3.14 64 位和网络），无需手动运行脚本。'
                  : '识别环境已就绪；缺失的模型会在首次使用时自动准备。'),
            setupRunning
              ? h('button', { type: 'button', className: 'mt-runtime-action', onClick: () => void store.cancelRuntimeSetup() }, '取消准备')
              : (!runtime?.python || runtime?.setup?.status === 'error') && h('button', {
              type: 'button',
              className: 'mt-runtime-action',
              disabled: phase !== 'idle',
              onClick: () => void store.prepareRuntime(),
            }, runtime?.setup?.status === 'error' ? '重试准备' : '立即准备'))),
          rows.length > 0 && h('div', { className: 'mt-search-bar' },
            h('input', { type: 'search', 'aria-label': '搜索字幕', placeholder: '搜索原文或译文…', value: query, onChange: e => store.setStreamQuery(e.target.value) }),
            needle && h('small', null, `匹配 ${visibleRows.length} / ${rows.length} 条`)),
          folded > 0 && h('div', { className: 'mt-folded-note', role: 'status', 'aria-live': 'polite' },
            `已折叠更早的 ${folded} 行：超出单场 2000 行上限的最旧记录已移出面板，导出文件不含这些行。`),
          h('div', { className: 'mt-entries', ref: list, tabIndex: 0, 'aria-label': '会议字幕', onScroll: e => { const el = e.currentTarget; following.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 8; } },
            windowStart > 0 && h('div', { className: 'mt-earlier-bar' },
              h('button', { className: 'mt-btn', onClick: loadEarlier }, `载入更早的 ${windowStart} 行`)),
            !rows.length && (phase === 'starting'
              ? h('div', { className: 'mt-empty' },
                  h('strong', null, setupRunning ? '正在准备运行环境…' : stream.engine === 'youdao' ? '正在连接有道识别…' : '正在加载语音模型…'),
                  h('p', null, setupRunning ? (runtime.setup.detail || '首次使用只需等待，完成后会自动继续。') : stream.engine === 'youdao' ? '正在建立识别连接，连上后自动开始转写。' : '正在把本机模型载入内存，载入完成后自动开始转写。'))
              : phase === 'recording'
              ? h('div', { className: 'mt-empty' },
                  h('strong', null, '正在监听，等待语音…'),
                  h('p', null, `${modeNames[mode]} · ${activeSourceSummary}`),
                  h('div', { className: 'mt-empty-meter' }, ['mic', 'output'].filter(k => mode === 'both' || mode === k).map(k => h('meter', { key: k, 'aria-hidden': true, title: `${modeNames[k]}音量`, min: 0, max: 1, value: Math.min(1, (levels[k] || 0) * 4) }))))
              : h('div', { className: 'mt-empty' },
                  h('strong', null, setupRunning ? '正在准备运行环境…' : !devicesLoaded ? '正在检查音频设备…' : unavailable ? '未检测到可用音频设备' : '准备就绪'),
                  h('p', null, setupRunning ? (runtime.setup.detail || '首次使用只需等待，安装完成后会自动继续。') : !devicesLoaded ? '正在读取本机音频输入与回环设备…' : unavailable ? '请连接麦克风，或到「音频设备」中刷新并选择设备。' : (stream.engine === 'youdao' ? '点击「开始实时识别」使用有道词典登录态转写，识别结果自带译文。' : '点击「开始实时识别」，模型会在本地加载并开始转写。')))),
            windowedRows.map(row => h(TranscriptEntry, { key: row.key, row, english, onRetry: store.translateRow })))));
    }

    const TEXT_SOURCE_LANGS = [
      ['auto', '自动检测'],
      ['zh-CN', '中文'],
      ['en', '英文'],
      ['ja', '日文'],
      ['ko', '韩文'],
      ['fr', '法文'],
      ['de', '德文'],
      ['es', '西班牙文'],
    ];
    const TEXT_TARGET_LANGS = TEXT_SOURCE_LANGS.slice(1).map(([v, l]) => [v, v === 'zh-CN' ? '简体中文' : l]);
    const TEXT_HISTORY_KEY = 'translator.text.history.v1';
    function readTextHistory() {
      try {
        const list = JSON.parse(localStorage.getItem(TEXT_HISTORY_KEY) || '[]');
        return Array.isArray(list) ? list.filter(x => x && typeof x.src === 'string' && typeof x.dst === 'string') : [];
      } catch { return []; }
    }
    function writeTextHistory(list) {
      try { localStorage.setItem(TEXT_HISTORY_KEY, JSON.stringify(list.slice(0, 20))); } catch {}
    }

    function TextTranslatorPanel({ store, onOpenSettings, dialogHost }) {
      const { text } = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      const { sourceLang, targetLang, sourceText, translatedText, busy, error, autoTranslate, history, backend, backendBusy, backendNotice } = text;
      const [copied, setCopied] = useState(false);
      const [copyFailed, setCopyFailed] = useState(false);
      const [copiedHistoryId, setCopiedHistoryId] = useState('');
      const copyTimer = useRef(null);
      const historyCopyTimer = useRef(null);
      const historyDialog = useRef(null);

      useEffect(() => () => { clearTimeout(copyTimer.current); clearTimeout(historyCopyTimer.current); }, []);

      const copyResult = async () => {
        if (!translatedText) return;
        try {
          await navigator.clipboard.writeText(translatedText);
          setCopyFailed(false);
          setCopied(true);
          clearTimeout(copyTimer.current);
          copyTimer.current = setTimeout(() => setCopied(false), 1800);
        } catch (e) {
          setCopied(false);
          setCopyFailed(true);
          clearTimeout(copyTimer.current);
          copyTimer.current = setTimeout(() => setCopyFailed(false), 2400);
          console.error('[translator] 复制译文失败', e);
        }
      };

      const copyHistoryItem = async (item) => {
        try {
          await navigator.clipboard.writeText(item.dst);
          setCopiedHistoryId(item.id);
          clearTimeout(historyCopyTimer.current);
          historyCopyTimer.current = setTimeout(() => setCopiedHistoryId(''), 1800);
        } catch {}
      };

      const langName = (code, list) => list.find(([k]) => k === code)?.[1] || code;
      const historyDialogEl = h('dialog', { className: 'mt-dialog mt-history-dialog', ref: historyDialog, 'aria-label': '最近翻译记录' },
        h('header', { className: 'mt-header' },
          iconHistory(18),
          h('strong', null, '最近翻译记录'),
          h('span', { className: 'mt-spacer' }),
          history.length > 0 && h('button', {
            type: 'button',
            className: 'mt-btn',
            onClick: store.clearTextHistory,
          }, iconTrash(14), '清空记录'),
          h('button', { type: 'button', className: 'mt-btn', onClick: () => historyDialog.current?.close() }, '完成')),
        h('div', { className: 'mt-history-list' },
          !history.length
            ? h('p', { className: 'mt-empty' }, '暂无翻译记录')
            : history.map(item => h('article', { key: item.id, className: 'mt-history-card' },
                h('div', { className: 'mt-history-card-meta' },
                  h('span', { className: 'mt-badge' }, `${langName(item.sourceLang, TEXT_SOURCE_LANGS)} → ${langName(item.targetLang, TEXT_TARGET_LANGS)}`),
                  item.at && h('span', null, new Date(item.at).toLocaleTimeString()),
                  h('span', { className: 'mt-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'mt-btn',
                    onClick: () => { void copyHistoryItem(item); },
                  }, copiedHistoryId === item.id ? '已复制' : '复制译文'),
                  h('button', {
                    type: 'button',
                    className: 'mt-btn',
                    onClick: () => {
                      store.restoreTextHistory(item);
                      historyDialog.current?.close();
                    },
                  }, '填入')),
                h('div', { className: 'mt-history-src' }, item.src),
                h('div', { className: 'mt-history-dst' }, item.dst)))));

      return h('div', { className: 'mt-stage' },
        dialogHost ? createPortal(historyDialogEl, dialogHost) : historyDialogEl,
        h('div', { className: 'mt-stage-inner' },
          h('div', { className: 'mt-page-head' },
            h('h1', null, '文本翻译'),
            h('p', null, '支持自动检测源语言与术语词库，停止输入后自动翻译。')),
          h('div', { className: 'mt-workbench' },
            h('div', { className: 'mt-workbench-bar' },
              h('div', { className: 'mt-lang-pair' },
                h('label', { className: 'mt-inline-field' },
                  h('span', null, '源语言'),
                  h('select', { 'aria-label': '源语言', value: sourceLang, onChange: e => store.changeSourceLang(e.target.value) },
                    TEXT_SOURCE_LANGS.map(([v, l]) => h('option', { key: v, value: v }, l)))),
                h('button', {
                  type: 'button',
                  className: 'mt-btn mt-quiet mt-swap-btn',
                  title: sourceLang === 'auto' ? '自动检测时不可互换语言' : '互换语言',
                  'aria-label': '互换语言',
                  disabled: sourceLang === 'auto' || busy,
                  onClick: store.swapTextLangs,
                }, '⇄'),
                h('label', { className: 'mt-inline-field' },
                  h('span', null, '目标语言'),
                  h('select', { 'aria-label': '目标语言', value: targetLang, onChange: e => store.changeTargetLang(e.target.value) },
                    TEXT_TARGET_LANGS.map(([v, l]) => h('option', { key: v, value: v }, l))))),
              h('div', { className: 'mt-toolbar-group mt-workbench-actions' },
                h('select', {
                  className: 'mt-backend-select',
                  'aria-label': '输入翻译接口',
                  title: '同一份设置：这里切换后，会议翻译和设置面板都会跟着变',
                  value: backend || 'custom',
                  disabled: backendBusy || !backend,
                  onChange: e => void store.setTextBackend(e.target.value),
                },
                  h('option', { value: 'custom' }, '自建接口'),
                  h('option', { value: 'youdao' }, '有道翻译')),
                h('label', { className: 'mt-auto-toggle', title: '停止输入 0.65 秒后自动翻译' },
                  h('input', { type: 'checkbox', checked: autoTranslate, onChange: e => store.setAutoTranslate(e.target.checked) }),
                  '自动翻译'),
                h('button', {
                  type: 'button',
                  className: 'mt-btn mt-quiet',
                  'aria-haspopup': 'dialog',
                  onClick: () => historyDialog.current?.showModal(),
                }, iconHistory(14), history.length ? `历史 (${history.length})` : '历史'),
                h('button', { type: 'button', className: 'mt-btn mt-quiet', onClick: () => onOpenSettings('terms') }, '术语词库'),
                (sourceText || translatedText || error || busy) && h('button', { type: 'button', className: 'mt-btn mt-quiet', onClick: store.clearTextAll }, iconTrash(14), '清空'),
                h('button', { type: 'button', className: 'mt-btn mt-primary', disabled: busy || !sourceText.trim(), onClick: () => void store.runTextTranslate() }, busy ? '翻译中…' : '翻译'))),
            backendNotice && h('p', { className: 'mt-backend-note', role: 'status' }, backendNotice),
            h('div', { className: 'mt-composer-grid' },
              h('div', { className: 'mt-source-well' },
                h('div', { className: 'mt-pane-label' }, '原文'),
                h('textarea', {
                  className: 'mt-text-area',
                  'aria-label': '输入要翻译的文本',
                  placeholder: '输入或粘贴要翻译的文本（Ctrl + Enter 立即翻译）…',
                  value: sourceText,
                  onChange: e => store.setSourceText(e.target.value),
                  onCompositionStart: () => store.setTextComposing(true),
                  onCompositionEnd: () => store.setTextComposing(false),
                  onKeyDown: e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void store.runTextTranslate();
                    }
                  },
                }),
                h('div', { className: 'mt-text-pane-foot' },
                  h('span', null, `${sourceText.length} 字`),
                  h('span', null, 'Ctrl + Enter'))),
              h('div', { className: 'mt-answer-well' },
                h('div', { className: 'mt-pane-label' }, '译文'),
                h('div', { className: `mt-text-output${!translatedText && !error ? ' mt-text-placeholder' : ''}`, 'aria-live': 'polite' },
                  error
                    ? h('div', { className: 'mt-text-error', role: 'alert' },
                        h('span', null, `翻译失败：${error}`),
                        h('div', { className: 'mt-toolbar-group' },
                          h('button', { type: 'button', className: 'mt-btn', onClick: () => void store.runTextTranslate() }, '重试'),
                          h('button', { type: 'button', className: 'mt-btn mt-quiet', onClick: () => onOpenSettings('api') }, '检查翻译接口')))
                    : (translatedText || (busy ? '正在翻译…' : '译文将显示在这里'))),
                h('div', { className: 'mt-text-pane-foot' },
                  h('span', null, busy ? '正在调用翻译接口…' : (translatedText ? `${translatedText.length} 字` : '')),
                  h('button', { type: 'button', className: 'mt-btn', disabled: !translatedText, onClick: () => void copyResult() }, copied ? '已复制' : copyFailed ? '复制失败' : '复制译文')))))));
    }

    function TranslatorPanel({ remote, store }) {
      const { activeTab, stream } = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [dialogHost, setDialogHost] = useState(null);
      const openSettingsRef = useRef(null);
      const modeTabsId = React.useId();
      const modeTabIds = ['text', 'meeting'];
      const openSettings = useCallback((tab) => { openSettingsRef.current?.(tab); }, []);
      return h('section', { className: 'mt-panel' }, h('style', null, CSS),
        h('header', { className: 'mt-topbar' },
          h('div', { className: 'mt-mode-tabs', role: 'tablist', 'aria-label': '翻译功能' },
            [['text', '输入翻译'], ['meeting', '会议翻译']].map(([id, label]) => h('button', {
              key: id,
              id: `${modeTabsId}-${id}`,
              type: 'button',
              role: 'tab',
              'aria-controls': `${modeTabsId}-${id}-panel`,
              'aria-selected': activeTab === id,
              tabIndex: activeTab === id ? 0 : -1,
              onClick: () => store.setActiveTab(id),
              onKeyDown: e => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                e.preventDefault();
                const idx = modeTabIds.indexOf(id);
                const next = e.key === 'Home' ? modeTabIds[0] : e.key === 'End' ? modeTabIds[modeTabIds.length - 1] : modeTabIds[(idx + (e.key === 'ArrowRight' ? 1 : modeTabIds.length - 1)) % modeTabIds.length];
                store.setActiveTab(next);
                e.currentTarget.ownerDocument.getElementById(`${modeTabsId}-${next}`)?.focus();
              },
            }, label))),
          h('div', { className: 'mt-topbar-actions' },
            h('button', {
              type: 'button',
              className: 'mt-topbar-btn',
              title: '翻译设置',
              'aria-label': '翻译设置',
              'aria-haspopup': 'dialog',
              onClick: () => openSettings(activeTab === 'text' ? 'api' : 'audio'),
            }, iconSettings(15), h('span', { className: 'mt-topbar-btn-label' }, '设置')))),
        h('div', {
          role: 'tabpanel',
          id: `${modeTabsId}-text-panel`,
          'aria-labelledby': `${modeTabsId}-text`,
          hidden: activeTab !== 'text',
          className: 'mt-tab-panel',
        }, h(TextTranslatorPanel, { store, onOpenSettings: openSettings, dialogHost })),
        h('div', {
          role: 'tabpanel',
          id: `${modeTabsId}-meeting-panel`,
          'aria-labelledby': `${modeTabsId}-meeting`,
          hidden: activeTab !== 'meeting',
          className: 'mt-tab-panel',
        }, h(StreamPanel, { remote, store, openSettingsRef, dialogHost })),
        h('div', { ref: setDialogHost }));
    }

    const maskPhone = value => String(value || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

    function ApiForm({remote, store, epoch}) {
      const [draft, set] = useState(null);
      const [busy, lock] = useState(false);
      const [notice, notify] = useState('');
      const [youdao, setYoudao] = useState(null);
      const [youdaoBusy, lockYoudao] = useState('');
      const [manual, setManual] = useState({ open: false, cookie: '', token: '' });
      useEffect(() => {
        let active = true;
        let lastConnected = null;
        const refreshYoudao = async () => {
          const s = await remote.translator.youdaoStatus().catch(() => null);
          if (!active || !s?.ok) return;
          const connected = Boolean(s.value?.connected);
          if (connected !== lastConnected) {
            lastConnected = connected;
            store?.refreshBackendHint?.();
            store?.refreshSpeech?.();
          }
          setYoudao(s.value);
        };
        (async () => { try {
          const [r] = await Promise.all([
            remote.translator.apiSettings(),
            refreshYoudao(),
          ]);
          if (!r.ok) throw new Error(r.error?.message || '读取接口配置失败');
          if (!active) return;
          set({ base: r.value.base, model: r.value.model, hasKey: r.value.hasKey, backend: r.value.backend || 'custom', key: '', clear: false });
        } catch(e) { if (!active) return; set(null); notify(e.message || String(e)); } })();
        const timer = setInterval(() => { void refreshYoudao(); }, 4000);
        const onFocus = () => { void refreshYoudao(); };
        window.addEventListener('focus', onFocus);
        return () => { active = false; clearInterval(timer); window.removeEventListener('focus', onFocus); };
      }, [remote, epoch]);
      const field = (id,label,type,placeholder) => h('label',{className:'mt-field'},label,h('input',{type,value:draft[id],placeholder,required:id !== 'key',disabled:busy || (id === 'key' && draft.clear),autoComplete:id === 'key'?'new-password':'off',onChange:e=>{set({...draft,[id]:e.target.value});notify('');}}));
      const runYoudao = async (key, task, success) => {
        if (youdaoBusy || !draft) return;
        lockYoudao(key); notify('');
        try {
          const r = await task();
          if (!r.ok) throw new Error(r.error?.message || '操作失败');
          if (r.value && typeof r.value.connected === 'boolean') setYoudao(r.value);
          store?.refreshBackendHint?.();
          notify(typeof success === 'function' ? success(r.value) : success);
        } catch(e) { notify(e.message || String(e)); } finally { lockYoudao(''); }
      };
      const reset = async () => {
        if (busy) return;
        lock(true); notify('');
        try {
          const r = await remote.translator.resetApiSettings();
          if (!r.ok) throw new Error(r.error?.message || '重置失败');
          set({ base: r.value.base, model: r.value.model, hasKey: r.value.hasKey, backend: r.value.backend || 'custom', key: '', clear: false });
          store?.adoptBackend(r.value.backend);
          notify('已恢复默认配置，原文件已备份为 .bak。');
        } catch(e) { notify(e.message || String(e)); } finally { lock(false); }
      };
      const submit = async e => {
        e.preventDefault(); if (busy || !draft) return; lock(true); notify('');
        try {
          const {base,model,key,clear,backend} = draft;
          const r = await remote.translator.saveApiSettings({base,model,key,clear,backend});
          if (!r.ok) throw new Error(r.error?.message || '保存失败');
          set({...r.value,key:'',clear:false});
          // Mirror the saved backend into the shared store so the two toolbars stop showing the
          // value they read at mount (the dialog owns the write, the toolbars must not keep a copy).
          store?.adoptBackend(r.value.backend);
          if (backend === 'youdao') notify(youdao?.connected ? '已保存，翻译将使用有道。' : '已保存。有道账号还没有连接，请先读取登录状态。');
          else notify('已保存，下次翻译即生效。');
        } catch(e) { notify(e.message || String(e)); } finally { lock(false); }
      };
      const backendChoice = draft && h('fieldset',{className:'mt-backend',disabled:busy},
        h('legend',null,'翻译后端'),
        [['custom','自建接口','使用自己的 OpenAI 兼容翻译接口'],['youdao','有道翻译','复用有道词典客户端里已登录的账号']].map(([value,label,hint]) =>
          h('label',{key:value,className:'mt-backend-option'},
            h('input',{type:'radio',name:'mt-translation-backend',value,checked:draft.backend===value,disabled:busy,onChange:()=>{set({...draft,backend:value});notify('');}}),
            h('span',null,label,h('small',null,hint)))));
      const customFields = draft && h(React.Fragment,null,
        field('base','API 基础地址','url','https://example.com/v1'),field('model','模型 ID','text','服务提供的模型名称'),
        field('key','API Key','password',draft.hasKey?'已设置，留空保留':'无需密钥可留空'),
        h('label',null,h('input',{type:'checkbox',checked:draft.clear,disabled:busy,onChange:e=>set({...draft,clear:e.target.checked,key:''})}),' 不使用密钥'));
      const youdaoPanel = draft && h('section',{className:'mt-youdao-card','aria-label':'有道账号'},
        h('div',{className:'mt-youdao-head'},
          h('strong',null,'有道翻译'),
          h('span',{className:'mt-youdao-state ' + (youdao?.connected ? 'is-ok' : 'is-off')}, youdao?.connected ? '已连接' : '未连接')),
        h('p',{className:'mt-youdao-line'}, youdao?.connected
          ? '账号：' + (maskPhone(youdao.phone) || '已登录') + (youdao.vip ? ' · ' + youdao.vip : '') + (youdao.source === 'client' ? '（读取自有道词典客户端）' : '（手动凭据）')
          : '尚未读取有道登录状态。'),
        h('p',{className:'mt-youdao-line mt-muted'}, youdao?.clientRunning
          ? '有道词典客户端：正在运行'
          : youdao?.connected
            ? '有道词典客户端：未运行（使用已保存的登录状态）'
            : youdao ? '有道词典客户端：未运行' : '有道词典客户端：检测中…'),
        h('p',{className:'mt-youdao-line mt-muted'}, '有道按整句直接翻译，术语词库的译法不会注入；识别结果仍会按术语表规范化。'),
        !youdao?.connected && youdao?.error ? h('p',{className:'mt-youdao-line mt-warn'}, youdao.error) : null,
        h('div',{className:'mt-youdao-actions'},
          h('button',{type:'button',className:'mt-btn mt-primary',disabled:Boolean(youdaoBusy),onClick:()=>runYoudao('connect',()=>remote.translator.youdaoConnect(),()=> '已读取有道登录状态')}, youdaoBusy==='connect'?'读取中…':'读取有道登录状态'),
          h('button',{type:'button',className:'mt-btn',disabled:Boolean(youdaoBusy),onClick:()=>runYoudao('open',()=>remote.translator.youdaoOpenClient(),v=>v?.alreadyRunning?'有道词典已经在运行':'已启动有道词典，请登录后点「读取有道登录状态」')},'打开有道词典'),
          youdao?.connected ? h('button',{type:'button',className:'mt-btn mt-quiet',disabled:Boolean(youdaoBusy),onClick:()=>runYoudao('disconnect',()=>remote.translator.youdaoDisconnect(),()=> '已断开有道账号')},'断开') : null),
        h('button',{type:'button',className:'mt-link',onClick:()=>setManual({...manual,open:!manual.open})}, manual.open ? '隐藏手动凭据' : '无法读取客户端？手动填写 Cookie 与令牌'),
        manual.open ? h('div',{className:'mt-manual'},
          h('label',{className:'mt-field'},'Cookie',h('textarea',{rows:3,value:manual.cookie,placeholder:'DICT_SESS=…; DICT_LOGIN=…',autoComplete:'off',spellCheck:false,onChange:e=>setManual({...manual,cookie:e.target.value})})),
          h('label',{className:'mt-field'},'ydtoken',h('input',{type:'password',value:manual.token,autoComplete:'off',onChange:e=>setManual({...manual,token:e.target.value})})),
          h('button',{type:'button',className:'mt-btn',disabled:Boolean(youdaoBusy),onClick:()=>runYoudao('manual',()=>remote.translator.youdaoConnectManual(JSON.stringify({cookie:manual.cookie,token:manual.token})),()=>{ setManual({open:false,cookie:'',token:''}); return '已保存手动凭据'; })},'保存手动凭据')) : null);
      /* The footer stays outside the draft guard: when the config file cannot be read there is no draft,
         and that is exactly when the error text and the recovery action must still be on screen. */
      return h('form',{className:'mt-api-form',onSubmit:submit},
        h('strong',null,'后端与凭据'),
        draft && h(React.Fragment,null, backendChoice, draft.backend === 'youdao' ? youdaoPanel : customFields),
        h('button',{className:'mt-btn mt-primary',disabled:busy || !draft,type:'submit'},busy?'保存中…':'保存翻译接口'),
        h('span',{role:'status'},notice || (!draft?'正在读取…':'')),
        !draft && notice && h('button',{type:'button',className:'mt-btn mt-quiet',disabled:busy,onClick:reset},'重置为默认配置'));
    }

    function NavigationIcon(props) {
      return h('span', { style: { display: 'inline-flex' } }, iconLanguages(props.size || 16));
    }

    /* ---------- plugin apply ---------- */

export default {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => installStyles());
        /* The panel renders Chinese strings directly; only the sidebar label is localized. */
        const copy = {
          translator: ['翻译', 'Translator'],
        };
        const dictionary = (index) => Object.fromEntries(Object.entries(copy).map(([key, values]) => [key, values[index]]));
        ctx.effect(() => ctx.locale.register(NS, { zh: dictionary(0), en: dictionary(1) }));

        /* remote.speech / remote.translator are only readable after mount + ctx.inject (see below). */

        let remote;
        let unavailable = '正在连接翻译服务…';
        const store = createTranslatorStore();
        ctx.effect(() => () => store.dispose());
        const listeners = new Set();
        const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
        const publish = (value) => {
          remote = value;
          store.setRemote(value);
          for (const listener of listeners) listener();
        };
        const bind = ctx.locale.bind(NS);
        /* A render error inside the panel used to blank the whole page: DSH drops a slot entry
           whose component throws, and nothing is logged anywhere the user can see. Keep the panel
           alive and put the message (plus the retry path) on screen instead. */
        class PanelBoundary extends React.Component {
          constructor(props) { super(props); this.state = { error: '' }; }
          static getDerivedStateFromError(error) { return { error: error?.message || String(error) }; }
          componentDidCatch(error) { console.error('[translator] 界面渲染出错', error); }
          render() {
            if (!this.state.error) return this.props.children;
            return h('div', { className: 'mt-crash', role: 'alert' },
              h('strong', null, '翻译界面出错'),
              h('p', null, this.state.error),
              h('button', { type: 'button', className: 'mt-btn', onClick: () => this.setState({ error: '' }) }, '重试渲染'));
          }
        }

        function MeetingPage() {
          const services = React.useSyncExternalStore(subscribe, () => remote || unavailable);
          if (typeof services === 'string') return h('p', { role: 'status' }, services);
          return h('div', { style: { height: '100%', overflow: 'hidden' } },
            h(PanelBoundary, null, h(TranslatorPanel, { remote: services, store })));
        }

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'translator',
        }, MeetingPage));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'translator', order: 30, locale: NS,
          label: () => bind('translator'),
        }, NavigationIcon));
        ctx.effect(async () => {
          let disposeRemote;
          try {
            disposeRemote = await ctx.remote.$mount(meetingRemote);
            unavailable = '正在连接翻译服务…';
            publish(undefined);
            const ui = ctx.inject(['remote.translator'], (scope) => {
              scope.effect(() => { publish(scope.remote); return () => publish(undefined); });
            });
            try { await ui; } catch (error) { await ui.dispose(); throw error; }
            return async () => { await ui.dispose(); await disposeRemote(); };
          } catch (error) {
            unavailable = `翻译接口连接失败：${error instanceof Error ? error.message : String(error)}`;
            publish(undefined);
            console.error('[translator] 连接翻译服务失败', error);
            if (disposeRemote) await disposeRemote();
          }
        });
      },
    };
