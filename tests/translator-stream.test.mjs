import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {readFileSync} from 'node:fs';
import {StreamingHost, setupPlan} from '../stream-host.mjs';

test('every client remote method is exposed by the host',()=>{
  const client=readFileSync(new URL('../src/client/index.tsx',import.meta.url),'utf8');
  const host=readFileSync(new URL('../index.js',import.meta.url),'utf8');
  const contract=client.match(/Object\.fromEntries\(\[([\s\S]*?)\]\.map\(method => /)?.[1];
  assert.ok(contract,'client remote contract not found');
  const methods=[...contract.matchAll(/'([^']+)'/g)].map(m=>m[1]);
  const marked=new Set([...host.matchAll(/mark\('([^']+)'\)/g)].map(m=>m[1]));
  const loop=host.match(/for \(const m of \[([^\]]*)\]\) mark\(m\)/)?.[1]??'';
  for(const method of loop.matchAll(/'([^']+)'/g)) marked.add(method[1]);
  for(const method of methods) assert.ok(marked.has(method),`${method} is missing a host remote mark`);
});

test('stream host refuses missing and malformed device selections before capture',()=>{
  const host=new StreamingHost();
  for(const request of [{},{mic:'bad id'},{output:'x'}]) assert.throws(()=>host.start(request));
  host.dispose();host.dispose();assert.equal(host.slots.local,null);
});

test('runtime setup plan picks only the script the requested capture needs',()=>{
  const missing={python:false,bilingual:false,sensevoice:false,english:false};
  const ready={python:true,bilingual:true,sensevoice:true,english:true};
  assert.deepEqual(setupPlan({engines:['youdao'],preview:false},missing),{kind:'stream',args:['-CaptureOnly'],label:'音频采集环境'});
  assert.equal(setupPlan({engines:['youdao'],preview:false},ready),null);
  assert.equal(setupPlan({engines:['local'],language:'en',model:'auto',preview:true},ready),null);
  assert.deepEqual(setupPlan({engines:['local'],language:'en',model:'auto',preview:true},missing),{kind:'stream',args:['-CaptureOnly'],label:'音频采集环境'});
  assert.equal(setupPlan({engines:['local'],language:'en',model:'auto',preview:false},{...missing,python:true}).kind,'english');
  assert.equal(setupPlan({engines:['local'],language:'zh',model:'sensevoice',preview:false},{...missing,python:true}).kind,'sensevoice');
  assert.equal(setupPlan({engines:['local'],language:'auto',model:'auto',preview:false},{...missing,python:true,sensevoice:true}),null);
  assert.equal(setupPlan({engines:['local'],language:'zh',model:'auto',preview:false},{...missing,python:true,bilingual:true}),null);
});

test('runtime setup runs in the background and exposes progress, success and missing Python errors',async()=>{
  const child=new EventEmitter();
  child.stdout=new PassThrough();
  child.stderr=new PassThrough();
  child.pid=12345;
  const calls=[];
  const missing={python:false,bilingual:false,sensevoice:false,english:false};
  const host=new StreamingHost({
    checkPython:async()=>{},
    spawnSetup:(file,args)=>{calls.push({file,args});return child;},
    readRuntime:()=>missing,
  });
  const started=await host.prepareRuntime({engines:['local'],language:'zh',model:'auto'});
  assert.equal(started.needed,true);
  assert.equal(started.setup.status,'running');
  assert.match(calls[0].file,/setup-stream\.ps1$/);
  assert.equal(host.runtimeState().setup.label,'中英双语识别环境');
  child.stdout.write('[translator] 正在下载模型文件：tokens.txt\n');
  assert.equal(host.runtimeState().setup.detail,'正在下载模型文件：tokens.txt');
  child.emit('close',0,null);
  assert.equal(host.runtimeState().setup.status,'done');
  host.dispose();

  const noPython=new StreamingHost({
    checkPython:async()=>{throw new Error('not found');},
    readRuntime:()=>missing,
  });
  const failed=await noPython.prepareRuntime({engines:['local'],language:'zh',model:'auto'});
  assert.equal(failed.setup.status,'error');
  assert.match(failed.setup.error,/3\.11–3\.14/);
  assert.match(failed.setup.error,/无需手动执行脚本/);
  noPython.dispose();
});
test('Python 3.11 through 3.14 on 64-bit Windows is accepted',async()=>{
  const {supportedPython}=await import('../stream-host.mjs');
  for(const version of ['3.11 64','3.12 64','3.13 64','3.14 64'])assert.equal(supportedPython(version),true,version);
  for(const version of ['3.10 64','3.15 64','3.14 32','Python 3.14.2'])assert.equal(supportedPython(version),false,version);
});
test('session cursor is isolated, bounded replay recovers latest utterance and ignores older events',()=>{
  const h=new StreamingHost();h.slots.local={id:'fixture',seq:4,ended:false,events:[{seq:3,kind:'warning'},{seq:4,kind:'partial'}],levels:{mic:0},snapshot:new Map([['mic:1',{seq:2,kind:'final'}],['mic:2',{seq:4,kind:'partial'}]])};
  assert.throws(()=>h.poll({id:'different',after:0}));
  assert.deepEqual(h.poll({id:'fixture',after:0}).events.map(x=>x.seq),[2,3,4]);
  assert.deepEqual(h.poll({id:'fixture',after:3}).events.map(x=>x.seq),[4]);
  assert.equal(h.slots.local.lease,undefined,'poll is not a heartbeat');
  assert.equal(h.heartbeat('fixture'),'ok');assert.ok(Number.isFinite(h.slots.local.lease));
  assert.throws(()=>h.heartbeat('wrong'));
});

test('an ended session stays pollable until the next start replaces it',()=>{
  const h=new StreamingHost();
  const s={id:'done',seq:1,ended:true,events:[{seq:1,kind:'ended'}],levels:{},snapshot:new Map()};
  h.retired.local=s;
  assert.equal(h.poll({id:'done',after:0}).ended,true);
  assert.equal(h.poll({id:'done',after:1}).ended,true);
});

function fakeWorker(){
  const child=new EventEmitter();
  const stdin=new PassThrough();
  const stdout=new PassThrough();
  const stderr=new PassThrough();
  const pcm=new PassThrough();
  stdin.on('finish',()=>{
    stdout.end(JSON.stringify({kind:'ended'})+'\n');
    child.emit('close',0,null);
  });
  child.stdin=stdin;child.stdout=stdout;child.stderr=stderr;child.stdio=[stdin,stdout,stderr,pcm];
  child.kill=()=>{stdout.end();child.emit('close',null,'SIGTERM');};
  return child;
}

test('youdao transient disconnects reconnect seamlessly while preserving monotonic utterances',async()=>{
  const sockets=[];
  let child;
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:async({onEvent})=>{
      const s={active:true,push(){},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}}};
      sockets.push({s,onEvent});
      queueMicrotask(()=>onEvent({type:'started'}));
      return s;
    },
  });
  const dev='a'.repeat(64);
  const id=await host.start({output:dev,engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  child.stdout.write(JSON.stringify({kind:'ready'})+'\n');
  sockets[0].onEvent({type:'final',segId:1,text:'hello',translation:'你好',start:100,end:1200});
  // Transient upstream drop should trigger reconnect rather than stopping the session.
  sockets[0].s.active=false;
  sockets[0].onEvent({type:'ended',code:'yd-nosound',reason:'前置静音检测超时'});
  await new Promise(r=>setTimeout(r,650));
  assert.equal(sockets.length,2);
  sockets[1].onEvent({type:'final',segId:1,text:'world',translation:'世界',start:200,end:900});
  const batch=host.poll({id,after:0});
  const finals=batch.events.filter(e=>e.kind==='final');
  assert.equal(finals.length,2);
  assert.equal(finals[0].utterance,1);
  assert.equal(finals[1].utterance,2);
  assert.ok(finals[1].start>=finals[0].end);
  assert.equal(batch.ended,false);
  assert.ok(batch.events.some(e=>e.kind==='warning'&&e.reason==='youdao-reconnecting'));
  assert.ok(batch.events.some(e=>e.kind==='ready'&&e.reason==='youdao-reconnected'));
  host.stop({id,reason:'user'});
  await new Promise(r=>setTimeout(r,20));
  assert.equal(host.poll({id,after:batch.events.at(-1).seq}).ended,true);
});

test('youdao overtime stops without reconnecting',async()=>{
  let child;
  const sockets=[];
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:async({onEvent})=>{
      const s={active:true,push(){},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}}};
      sockets.push({s,onEvent});
      return s;
    },
  });
  const dev='b'.repeat(64);
  const id=await host.start({output:dev,engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  sockets[0].s.active=false;
  sockets[0].onEvent({type:'ended',code:'yd-overtime',reason:'有道同传时长已用完'});
  await new Promise(r=>setTimeout(r,50));
  assert.equal(sockets.length,1);
  const batch=host.poll({id,after:0});
  assert.equal(batch.ended,true);
  assert.ok(batch.events.some(e=>e.kind==='warning'&&e.text.includes('有道同传时长已用完')));
});

test('audio captured during the youdao handshake is buffered, then flushed to the socket',async()=>{
  // The socket only exists after token+meeting+websocket (1-2 s). Speech in that window used to be
  // dropped, which clipped the first sentence of every meeting.
  let child;let release;const gate=new Promise(resolve=>{release=resolve;});
  const pushed=[];
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:async({onEvent})=>{
      await gate;
      const s={active:true,push(chunk){pushed.push(chunk.length);},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}}};
      queueMicrotask(()=>onEvent({type:'started'}));
      return s;
    },
  });
  const pending=host.start({mic:'c'.repeat(64),engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  // Capture is already running while the handshake waits.
  assert.ok(child,'capture starts before the socket is opened');
  child.stdio[3].write(Buffer.alloc(2000,1));
  child.stdio[3].write(Buffer.alloc(3000,2));
  assert.equal(pushed.length,0,'nothing is sent before the socket exists');
  release();
  const id=await pending;
  await new Promise(r=>setTimeout(r,10));
  // 5000 buffered bytes are handed over as one 3200-byte chunk plus a 1800-byte remainder.
  assert.deepEqual(pushed,[3200]);
  child.stdio[3].write(Buffer.alloc(1400,3));
  await new Promise(r=>setTimeout(r,10));
  assert.deepEqual(pushed,[3200,3200]);
  host.dispose();
  assert.ok(id);
});

test('a rejected youdao handshake takes the already-running capture down with it',async()=>{
  let killed=false;const child=fakeWorker();const kill=child.kill;
  child.kill=()=>{killed=true;kill();};
  const host=new StreamingHost({
    spawnWorker:()=>child,
    openYoudao:async()=>{throw Object.assign(new Error('会议模式不可用'),{code:'yd-meeting'});},
  });
  await assert.rejects(host.start({mic:'d'.repeat(64),engine:'youdao',language:'en',from:'en',to:'zh-CN'}),/会议模式不可用/);
  assert.equal(killed,true,'the microphone is released when the handshake fails');
  assert.equal(host.slots.local,null);
});

test('a youdao reconnect re-joins the meeting instead of creating a new one',async()=>{
  // Every reconnect used to call createMeeting again, leaving one meeting behind per network blip.
  const opened=[];
  let child;
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:async({onEvent,meetingId})=>{
      const s={active:true,meetingId:'meeting-7',released:false,abandoned:false,
        push(){},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}},
        releaseMeeting(){s.released=true;},abandonMeeting(){s.abandoned=true;}};
      opened.push({meetingId,onEvent,s});
      queueMicrotask(()=>onEvent({type:'started'}));
      return s;
    },
  });
  const dev='e'.repeat(64);
  const id=await host.start({output:dev,engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  child.stdout.write(JSON.stringify({kind:'ready'})+'\n');
  assert.equal(opened[0].meetingId,'','the first connection creates the meeting');
  opened[0].s.active=false;
  opened[0].onEvent({type:'ended',code:'yd-nosound',reason:'前置静音检测超时'});
  await new Promise(r=>setTimeout(r,650));
  assert.equal(opened.length,2);
  assert.equal(opened[1].meetingId,'meeting-7','the reconnect joins the meeting the first socket created');
  assert.equal(opened[0].s.released,true,'the dropped socket must not leave the meeting');
  assert.equal(opened[0].s.abandoned,false);
  host.stop({id,reason:'user'});
  await new Promise(r=>setTimeout(r,20));
});

test('a failed youdao reconnect leaves the meeting instead of keeping it open',async()=>{
  let child;
  const opened=[];
  let attempt=0;
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:async({onEvent})=>{
      if(attempt++>0)throw Object.assign(new Error('无法连接有道同传服务'),{code:'yd-network'});
      const s={active:true,meetingId:'meeting-9',abandoned:false,
        push(){},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}},
        releaseMeeting(){},abandonMeeting(){s.abandoned=true;}};
      opened.push({s,onEvent});
      queueMicrotask(()=>onEvent({type:'started'}));
      return s;
    },
  });
  const dev='f'.repeat(64);
  const id=await host.start({output:dev,engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  child.stdout.write(JSON.stringify({kind:'ready'})+'\n');
  opened[0].s.active=false;
  opened[0].onEvent({type:'ended',code:'yd-nosound',reason:'前置静音检测超时'});
  await new Promise(r=>setTimeout(r,900));
  assert.equal(attempt,2,'one reconnect is attempted');
  assert.equal(opened[0].s.abandoned,true,'the abandoned meeting is left behind');
  assert.equal(host.poll({id,after:0}).ended,true);
});

test('stopping while a youdao reconnect is in flight leaves the parked meeting',async()=>{
  // The old socket parks its meeting for the reconnect. If the user stops before the new socket is
  // up, nobody will re-join it, so the stop must exit the meeting instead of leaking it.
  let child;
  const opened=[];
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:({onEvent})=>{
      if(opened.length>0)return new Promise(()=>{});
      const s={active:true,meetingId:'meeting-11',abandoned:false,
        push(){},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}},
        releaseMeeting(){},abandonMeeting(){s.abandoned=true;}};
      opened.push({s,onEvent});
      queueMicrotask(()=>onEvent({type:'started'}));
      return Promise.resolve(s);
    },
  });
  const dev='1'.repeat(64);
  const id=await host.start({output:dev,engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  child.stdout.write(JSON.stringify({kind:'ready'})+'\n');
  opened[0].s.active=false;
  opened[0].onEvent({type:'ended',code:'yd-nosound',reason:'前置静音检测超时'});
  await new Promise(r=>setTimeout(r,650));
  host.stop({id,reason:'user'});
  await new Promise(r=>setTimeout(r,50));
  assert.equal(opened[0].s.abandoned,true,'the parked meeting is left when the session stops');
  assert.equal(host.poll({id,after:0}).ended,true);
});

test('a final repeated verbatim is dropped, a short interjection still comes through',async()=>{
  const sockets=[];
  let child;
  const host=new StreamingHost({
    spawnWorker:()=>{child=fakeWorker();return child;},
    openYoudao:async({onEvent})=>{
      const s={active:true,push(){},stop(){if(s.active){s.active=false;onEvent({type:'ended',code:'',reason:''});}}};
      sockets.push({s,onEvent});
      queueMicrotask(()=>onEvent({type:'started'}));
      return s;
    },
  });
  const dev='a'.repeat(64);
  const id=await host.start({output:dev,engine:'youdao',language:'en',from:'en',to:'zh-CN'});
  child.stdout.write(JSON.stringify({kind:'ready'})+'\n');
  const push=(seg,text)=>sockets[0].onEvent({type:'final',segId:seg,text,start:seg*1000,end:seg*1000+800});
  push(1,'JST, JST, PST, PST');
  push(2,'JST, JST, PST, PST');
  push(3,'No');
  push(4,'No');
  const finals=host.poll({id,after:0}).events.filter(e=>e.kind==='final');
  assert.deepEqual(finals.map(e=>e.text),['JST, JST, PST, PST','No','No']);
  host.dispose();
});

test('mid-session switch is written to the running worker instead of restarting the session',()=>{
  const host=new StreamingHost();
  const child=fakeWorker();
  const lines=[];
  child.stdin.on('data',b=>lines.push(...String(b).split('\n').filter(Boolean)));
  host.slots.local={id:'s1',child,stopping:false,abandoned:false,live:null,engine:'local'};
  const dev='b'.repeat(64);
  assert.equal(host.switch({id:'s1',mic:dev,output:'',language:'auto'}),'ok');
  assert.deepEqual(JSON.parse(lines.at(-1)),{cmd:'reconfigure',mic:dev,output:'',language:'auto'});
  assert.equal(host.slots.local.id,'s1','the session is not replaced');
  assert.throws(()=>host.switch({id:'s1',mic:'bad'}),/有效的音频设备/);
  assert.throws(()=>host.switch({id:'s1',language:'fr'}),/不支持的识别语言/);
  assert.throws(()=>host.switch({id:'s1',model:'whisper-large'}),/不支持的识别模型/);
  assert.throws(()=>host.switch({id:'other',mic:dev}),/会话已结束/);
  // Pinning a model travels on its own, without touching the devices or the language.
  assert.equal(host.switch({id:'s1',model:'sensevoice'}),'ok');
  assert.deepEqual(JSON.parse(lines.at(-1)),{cmd:'reconfigure',model:'sensevoice'});
  // Youdao pins its language in the socket, but its capture device can still be swapped.
  host.slots.local={id:'s2',child,stopping:false,abandoned:false,live:{},engine:'youdao'};
  assert.throws(()=>host.switch({id:'s2',mic:dev,language:'en'}),/有道识别/);
  assert.throws(()=>host.switch({id:'s2',model:'english'}),/有道识别/);
  assert.equal(host.switch({id:'s2',output:dev}),'ok');
  assert.deepEqual(JSON.parse(lines.at(-1)),{cmd:'reconfigure',output:dev});
});

test('local and youdao capture sessions run side by side on the same device', async () => {
  // Dual mode feeds one microphone into two independent sessions; neither may evict the other.
  const dev = 'c'.repeat(64);
  const host = new StreamingHost({
    spawnWorker: () => fakeWorker(),
    openYoudao: async () => ({ active: true, push() {}, stop() {} }),
  });
  const local = await host.start({ mic: dev, engine: 'local', language: 'auto', model: 'auto' });
  const youdao = await host.start({ mic: dev, engine: 'youdao', language: 'en', from: 'en', to: 'zh-CN' });
  assert.notEqual(local, youdao);
  assert.equal(host.slots.local.id, local);
  assert.equal(host.slots.youdao.id, youdao);
  assert.equal(host.slots.local.engine, 'local');
  assert.equal(host.slots.youdao.engine, 'youdao');
  assert.throws(() => host.start({ mic: dev, engine: 'local' }), /本地识别已在运行/);
  assert.throws(() => host.start({ mic: dev, engine: 'youdao', language: 'en' }), /有道识别已在运行/);
  // Polling one pane must not disturb the other.
  assert.deepEqual(host.poll({ id: youdao, after: 0 }).events, []);
  host.stop({ id: local });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(host.slots.local, null);
  assert.ok(host.slots.youdao, 'stopping one engine leaves the other running');
  assert.equal(host.poll({ id: youdao, after: 0 }).ended, false);
  host.dispose();
});
