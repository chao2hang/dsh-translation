import {matcher} from './glossary.mjs';
import {diagnostic} from './diagnostics.mjs';
import {spawn, execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync,readdirSync} from 'node:fs';
import {YoudaoRealtime, realtimeLanguage} from './youdao.mjs';
import {promisify} from 'node:util';
const root=join(homedir(),'.dsh','translator');
// The optional Cantonese model decides whether `auto` needs the bilingual Zipformer at all.
// Keep this list identical to SENSEVOICE in stream_worker.py.
const sensevoiceFiles=[['sensevoice','models','sensevoice-onnx','model.int8.onnx'],
  ['sensevoice','models','sensevoice-onnx','tokens.txt'],['sensevoice','models','silero','silero_vad.onnx']];
const sensevoiceReady=()=>sensevoiceFiles.every(parts=>existsSync(join(root,...parts)));
const bilingualReady=()=>existsSync(join(root,'stream-model-98590b7ed6443e77b714204da2757d75e1a642f4','READY'));
const englishReady=()=>existsSync(join(root,'eval-models','whisper','model.bin'))&&existsSync(join(root,'eval-models','vosk-model-small-en-us-0.15','am','final.mdl'));
// setup-stream.ps1 and setup-english.ps1 create eval-venv. stream-venv is the legacy
// location from older setup-stream.ps1 releases and is still accepted, so upgrading the
// plugin never strands a working installation.
const venvs=[join(root,'eval-venv','Scripts','python.exe'),join(root,'stream-venv','Scripts','python.exe')];
const script=fileURLToPath(new URL('./stream_worker.py',import.meta.url));
const setupScripts={
  stream:fileURLToPath(new URL('./setup-stream.ps1',import.meta.url)),
  english:fileURLToPath(new URL('./setup-english.ps1',import.meta.url)),
  sensevoice:fileURLToPath(new URL('./setup-sensevoice.ps1',import.meta.url)),
};
/** Candidate Python 3.11–3.14 interpreters, including installs that do not register with py.exe. */
function pythonExeCandidates(){
  const list=venvs.slice();
  const uvRoot=join(process.env.APPDATA||join(homedir(),'AppData','Roaming'),'uv','python');
  try{for(const name of readdirSync(uvRoot))if(/^cpython-3\.(11|12|13|14)(\.|-)/.test(name))list.push(join(uvRoot,name,'python.exe'));}catch{}
  const local=process.env.LOCALAPPDATA||join(homedir(),'AppData','Local');
  for(const minor of [14,13,12,11]){
    list.push(join(local,'Programs','Python',`Python3${minor}`,'python.exe'));
    if(process.env.ProgramFiles)list.push(join(process.env.ProgramFiles,`Python3${minor}`,'python.exe'));
  }
  return list;
}
const pythonProbe="import sys; print('%d.%d %d' % (sys.version_info[0], sys.version_info[1], 64 if sys.maxsize > 2**32 else 32))";
export function supportedPython(output){
  const match=String(output||'').match(/^(\d+)\.(\d+) (64|32)$/m);
  return Boolean(match&&Number(match[1])===3&&Number(match[2])>=11&&Number(match[2])<=14&&match[3]==='64');
}
async function probePython(exe,prefix=[]){
  try{
    const {stdout}=await promisify(execFile)(exe,[...prefix,'-c',pythonProbe],{windowsHide:true,timeout:10000});
    return supportedPython(stdout.trim());
  }catch{return false;}
}
async function detectPython(){
  for(const exe of pythonExeCandidates()){
    if(!existsSync(exe))continue;
    if(await probePython(exe))return;
  }
  if(await probePython('python'))return;
  for(const version of ['3.14','3.13','3.12','3.11']){
    if(await probePython('py',['-'+version]))return;
  }
  throw new Error('未找到可用的 Python 3.11–3.14（64 位）');
}
/** Filesystem state the panel uses to explain why capture is not ready yet. */
export function runtimeInfo(){
  return {
    python:venvs.some(path=>existsSync(path)),
    bilingual:bilingualReady(),
    sensevoice:sensevoiceReady(),
    english:englishReady(),
  };
}
/**
 * Pick the one setup script needed for a requested capture. Preview never loads a model;
 * Youdao only needs capture dependencies. A missing venv is always handled by the chosen
 * script because every setup script creates it when absent.
 */
export function setupPlan({engines=['local'],language='en',model='auto',preview=false}={},runtime=runtimeInfo()){
  const list=Array.isArray(engines)?engines:['local'];
  const local=!preview&&list.includes('local');
  if(!local){
    return runtime.python?null:{kind:'stream',args:['-CaptureOnly'],label:'音频采集环境'};
  }
  const english=model==='english'||(model==='auto'&&language==='en');
  if(english)return runtime.python&&runtime.english?null:{kind:'english',args:[],label:'英文识别环境'};
  if(model==='sensevoice')return runtime.python&&runtime.sensevoice?null:{kind:'sensevoice',args:[],label:'粤语/多语种识别环境'};
  if(model==='auto'&&language==='auto'&&runtime.sensevoice)return runtime.python?null:{kind:'sensevoice',args:[],label:'粤语/多语种识别环境'};
  return runtime.python&&runtime.bilingual?null:{kind:'stream',args:[],label:'中英双语识别环境'};
}
// A cancelled session must never keep the microphone: give a normal stop this long to
// flush final text, then kill the worker. Session-abandoning stops kill immediately.
const STOP_GRACE_MS=10000;
// Audio captured while the Youdao socket is still opening (token, meeting and websocket take
// 1-2 s) is kept here instead of dropped, so the first sentence of a meeting is not clipped.
// 3 s of 16 kHz PCM16; the socket trims to its own 2 s ceiling.
const PREBUFFER=96000;
/** Absolute interpreter for the recognition worker; throws an actionable setup error. */
export function venvPython(){
  const found=venvs.find(path=>existsSync(path));
  if(found)return found;
  throw Error('本机语音识别运行环境尚未准备：请点击「准备运行环境」，首次开始识别时也会自动准备。');
}
export class StreamingHost {
  constructor({openYoudao=YoudaoRealtime.open,spawnWorker=null,checkPython=null,spawnSetup=null,readRuntime=null}={}){
    this.openYoudao=openYoudao;
    this.spawnWorker=spawnWorker;
    this.readRuntime=readRuntime||runtimeInfo;
    this.checkPython=checkPython||detectPython;
    this.spawnSetup=spawnSetup||((file,args)=>spawn('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',file,...args],{windowsHide:true,stdio:['ignore','pipe','pipe']}));
    this.setupChild=null;
    this.setupId=0;
    this.setup={id:0,status:'idle',kind:'',label:'',detail:'',error:'',startedAt:0,finishedAt:0};
    // One live session per engine, so the local model and the Youdao socket can transcribe the
    // same meeting side by side. Each key keeps at most one session; `retired` holds the finished
    // one until its client has polled the final `ended` marker.
    this.slots={local:null,youdao:null};
    this.retired={local:null,youdao:null};
  }
  async devices(){
    const python=this.spawnWorker?'python':venvPython();
    const {stdout}=await promisify(execFile)(python,[script,'devices'],{windowsHide:true,timeout:10000}); return JSON.parse(stdout);
  }
  runtimeState(){ return {...this.readRuntime(),setup:{...this.setup}}; }
  setupStatus(){ return {...this.setup}; }
  /**
   * Start the one setup script the current capture needs. The panel polls runtimeState()
   * for progress; finishing successfully means the same start call can continue without
   * the user opening a terminal.
   */
  async prepareRuntime(request={}){
    const plan=setupPlan(request,this.readRuntime());
    if(!plan)return {needed:false,setup:{...this.setup}};
    if(this.setup.status==='running')return {needed:true,setup:this.setupStatus()};
    this.setup={id:++this.setupId,status:'running',kind:plan.kind,label:plan.label,detail:'正在检查 64 位 Python…',error:'',startedAt:Date.now(),finishedAt:0};
    const setupId=this.setup.id;
    let pythonOk=true;
    try{await this.checkPython();}catch{pythonOk=false;}
    if(this.setup.id!==setupId||this.setup.status!=='running')return {needed:true,setup:this.setupStatus()};
    if(!pythonOk){
      const now=Date.now();
      this.setup={...this.setup,status:'error',detail:'未检测到可用的 Python',error:'未检测到可用的 Python（需要 3.11–3.14 的 64 位版本）。请安装任一版本并勾选“Add python.exe to PATH”，然后点击「重试」；运行环境本身会自动准备，无需手动执行脚本。',finishedAt:now};
      return {needed:true,setup:this.setupStatus()};
    }
    let child;
    try{
      child=this.spawnSetup(setupScripts[plan.kind],plan.args);
    }catch(error){
      const now=Date.now();
      this.setup={...this.setup,status:'error',detail:'无法启动安装脚本',error:error?.message||'无法启动安装脚本',finishedAt:now};
      return {needed:true,setup:this.setupStatus()};
    }
    this.setupChild=child;
    this.setup={...this.setup,status:'running',detail:'正在启动安装脚本…',error:'',finishedAt:0};
    let raw='';
    const onData=chunk=>{
      if(this.setupChild!==child)return;
      for(const line of String(chunk).split(/\r?\n/)){
        const text=line.replace(/\x1b\[[0-9;]*m/g,'').trim();
        if(!text)continue;
        const marker=text.match(/^\[translator\]\s*(.+)$/);
        if(marker)this.setup.detail=marker[1].slice(0,180);
        else raw=text;
      }
    };
    child.stdout?.on?.('data',onData);
    child.stderr?.on?.('data',onData);
    const finish=code=>{
      if(this.setupChild!==child)return;
      this.setupChild=null;
      if(this.setup.status!=='running')return;
      if(code===0){
        this.setup={...this.setup,status:'done',detail:'运行环境已准备完成',finishedAt:Date.now()};
      }else{
        const reason=raw?raw.slice(0,240):Number.isInteger(code)?`安装脚本退出码 ${code}`:'安装脚本未完成';
        this.setup={...this.setup,status:'error',error:`运行环境准备失败：${reason}`,finishedAt:Date.now()};
      }
    };
    child.on?.('error',error=>{
      if(this.setupChild!==child)return;
      this.setupChild=null;
      this.setup={...this.setup,status:'error',detail:'无法启动安装脚本',error:error?.message||'无法启动安装脚本',finishedAt:Date.now()};
    });
    child.on?.('close',finish);
    return {needed:true,setup:this.setupStatus()};
  }
  cancelSetup(){
    const child=this.setupChild;
    if(!child){
      if(this.setup.status==='running')this.setup={...this.setup,status:'idle',detail:'已取消运行环境准备',finishedAt:Date.now()};
      return;
    }
    this.setupChild=null;
    this.setup={...this.setup,status:'idle',detail:'已取消运行环境准备',finishedAt:Date.now()};
    try{
      if(process.platform==='win32'&&child.pid){
        const killer=spawn('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
        killer.unref?.();
      }else child.kill?.();
    }catch{}
  }
  start({mic,output,preview=false,terms=[],language='en',model='auto',engine='local',from,to}){
    const slot=engine==='youdao'?'youdao':'local';
    if(this.slots[slot]) throw Error(slot==='youdao'?'有道识别已在运行，请先停止':'本地识别已在运行，请先停止');
    // A new session supersedes the closed one that may still be waiting for its final poll.
    this.retired[slot]=null;
    const python=this.spawnWorker?'python':venvPython();
    const lang=['en','zh','auto'].includes(language)?language:'en';
    // 'auto' keeps the language-driven choice; anything else pins the local model regardless of
    // the direction's source, so a bilingual meeting can force the streaming model over SenseVoice.
    const md=['auto','zipformer','english','sensevoice'].includes(model)?model:'auto';
    // Youdao streams through its own realtime socket: no local model, one audio source, no preview.
    const live=engine==='youdao';
    if(live&&preview) throw Error('有道识别不支持试听电平');
    // Injected workers are transport fakes; model readiness only applies to the real worker.
    if(!preview&&!live&&!this.spawnWorker){
      const english=md==='english'||(md==='auto'&&lang==='en');
      const sense=md==='sensevoice'||(md==='auto'&&lang==='auto');
      if(english&&(!existsSync(join(root,'eval-models','whisper','model.bin'))||!existsSync(join(root,'eval-models','vosk-model-small-en-us-0.15','am','final.mdl')))) throw Error('本机英文识别模型不完整，请点击「准备运行环境」重试');
      if(md==='sensevoice'&&!sensevoiceReady()) throw Error('粤语/多语种模型未安装，请点击「准备运行环境」重试');
      // `auto` matches SenseVoice first, so it only needs the bilingual model once that is missing.
      if(!english&&!(sense&&sensevoiceReady())&&!bilingualReady()) throw Error('本机识别模型未就绪，请点击「准备运行环境」重试');
    }
    const devices=Object.fromEntries(Object.entries({mic,output}).filter(([,id])=>id));
    if(!Object.keys(devices).length||Object.values(devices).some(id=>!/^[a-f0-9]{64}$/.test(id))) throw Error('请选择有效的音频设备');
    const match=matcher(terms);const id=randomUUID(); if(preview===true)devices.preview=true;else devices.language=lang;
    if(!preview)devices.model=md;
    if(live)devices.engine='youdao';
    const tag=id.slice(0,8); const log=(event,fields={})=>diagnostic('stream.'+event,{session:tag,...fields});
    log('start',{mic:!!mic,output:!!output,preview,model:md,engine:live?'youdao':'local'});
    const counts={partial:0,final:0};
    const s=this.slots[slot]={id,child:null,seq:0,events:[],snapshot:new Map(),lastFinal:new Map(),lease:Date.now(),ended:false,levels:{},stopping:false,abandoned:false,live:null,liveDone:!live,workerDone:false,liveGen:0,reconnecting:false,reconnects:[],meetingId:'',prevLive:null,segOffset:0,maxSeg:0,timeOffsetMs:0,maxEndMs:0,sessionStartAt:Date.now(),pre:[],preBytes:0,feed:null,lastUtt:0,engine:live?'youdao':'local'};
    const emit=e=>{if(e.kind==='final'){if(terms.length)e={...e,text:match(e.text).normalized,canonical:true};
      // The same utterance arrives twice when the forced 16 s cut and an endpoint overlap, and a
      // repeated line reads as if it were said twice. Only long-enough repeats are dropped, so a
      // genuine two-word «Yes.» still comes through.
      const key=e.source+':'+String(e.text||'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
      if(key.length>=12&&s.lastFinal.get(e.source)===key){log('final.duplicate',{source:e.source});return;}
      s.lastFinal.set(e.source,key);}
      if(e.kind in counts){counts[e.kind]++;if(counts[e.kind]===1||e.kind==='final')log(e.kind,{count:counts[e.kind],source:e.source});}else if(['ready','ended','warning','error'].includes(e.kind)){log(e.kind,{source:e.source,reason:e.reason||(e.kind==='warning'?(e.text?.includes('过载')?'overrun':'device-interrupted'):undefined),code:typeof e.code==='string'||Number.isInteger(e.code)?e.code:undefined,exception:/^[A-Za-z]{1,40}(Error|Exception)$/.test(e.exception||'')?e.exception:undefined,line:Number.isInteger(e.line)?e.line:undefined});}const row={...e,seq:++s.seq};s.events.push(row);if(['partial','correcting','final'].includes(e.kind))s.snapshot.set(`${e.source}:${e.utterance}`,row);if(s.events.length>2048)s.events.shift();};
    // Ended only once the worker is gone AND the Youdao socket has flushed its finals; the
    // transcript panel stops polling on this marker.
    const maybeFinish=()=>{if(s.ended||!s.workerDone||!s.liveDone)return;s.ended=true;emit({kind:'ended'});};
    // Spawns the capture worker; split out so a rejected Youdao handshake leaves no session behind.
    const attach=()=>{
      clearTimeout(s.watchdog);s.watchdog=undefined;
      const child=this.spawnWorker
        ?this.spawnWorker(python,['-X','faulthandler','-u',script,'run',JSON.stringify(devices)],{windowsHide:true,stdio:live?['pipe','pipe','pipe','pipe']:['pipe','pipe','pipe']})
        :spawn(python,['-X','faulthandler','-u',script,'run',JSON.stringify(devices)],{windowsHide:true,stdio:live?['pipe','pipe','pipe','pipe']:['pipe','pipe','pipe']});
      s.child=child;
      if(live){
        // The worker writes 16 kHz PCM on fd 3 in ~10 ms frames; the socket wants ~100 ms chunks.
        let pending=Buffer.alloc(0);
        const feed=chunk=>{
          pending=pending.length?Buffer.concat([pending,chunk]):chunk;
          while(pending.length>=3200){s.live.push(pending.subarray(0,3200));pending=pending.subarray(3200);}
          if(s.live.dropped&&!s.uplinkWarned){s.uplinkWarned=true;emit({kind:'warning',text:'上行网络较慢，部分音频已丢弃（实时识别宁可丢帧也不积压）'});}
          else if(!s.live.dropped)s.uplinkWarned=false;
        };
        // The socket does not exist yet while the handshake runs; hold the audio until it does.
        s.feed=feed;
        child.stdio[3].on('error',()=>{});
        child.stdio[3].on('data',chunk=>{
          if(!s.live){
            if(s.preBytes+chunk.length<=PREBUFFER){s.pre.push(Buffer.from(chunk));s.preBytes+=chunk.length;}
            return;
          }
          if(!s.live.active){s.pre=[];s.preBytes=0;return;}
          feed(chunk);
        });
      }
      createInterface({input:child.stderr}).on('line',line=>{const frame=/stream_worker\\.py\\", line (\\d+)/.exec(line);if(frame)log('worker.frame',{line:Number(frame[1])});else if(/fatal python error|windows fatal exception|access violation/i.test(line))log('worker.native-fault');else if(/traceback/i.test(line))log('worker.traceback');});
      child.stdin.on('error',()=>{});child.stdin.write(JSON.stringify({terms:preview?[]:terms})+'\n');
      // Free the start slot as soon as the child is gone, even when no UI polls again. The last
      // session itself stays pollable once through `retired`, so a client that is still polling
      // can collect its remaining finals and the `ended` marker without a spurious error.
      const retire=()=>{
        if(this.slots[slot]!==s)return;
        this.slots[slot]=null;this.retired[slot]=s;clearInterval(s.watch);clearTimeout(s.kill);s.kill=undefined;
      };
      createInterface({input:child.stdout}).on('line',line=>{try{const e=JSON.parse(line); if(e.kind==='level')s.levels[e.source]=e.value;else if(e.kind==='ended'){s.workerDone=true;maybeFinish();}else emit(e);}catch{emit({kind:'error',text:'无法读取采集事件'});}});
      child.on('error',e=>{emit({kind:'error',text:e.message});s.workerDone=true;s.liveDone=true;maybeFinish();});
      child.on('close',(code,signal)=>{log('close',{code,signal,requested:s.stopping,...counts});if(code && !s.ended)emit({kind:'error',text:`采集进程退出 (${code})`});s.workerDone=true;maybeFinish();if(!s.liveDone){clearTimeout(s.flush);s.flush=setTimeout(()=>{s.liveDone=true;maybeFinish();},6000);s.flush.unref();}retire();});
      s.watch=setInterval(()=>{if(Date.now()-s.lease>60000){if(!s.stopping&&!s.ended)this.stop({id:s.id,reason:'lease-timeout'});else if(s.ended)this.dispose('lease-timeout');}},1000);s.watch.unref();
      return s.id;
    };
    if(!live) return attach();
    // Capture first, connect second: the handshake takes 1-2 s and anything spoken during it would
    // otherwise be lost. The buffered pre-roll is flushed once the socket is open.
    const started=attach();
    // The REST and websocket calls are each bounded, but a wedged handshake must still never keep
    // the microphone open: kill the capture worker if no socket exists after 30 s.
    s.watchdog=setTimeout(()=>{
      if(s.live||s.ended||s.abandoned)return;
      log('handshake.timeout');
      s.abandoned=true;s.liveDone=true;
      try{s.child?.kill();}catch{}
    },30000);
    s.watchdog.unref();
    return (async()=>{
      const openLive=(meeting,gen)=>this.openYoudao({from:from||realtimeLanguage(lang),to:to||'en',vad:{tail:2000},meeting,meetingId:s.meetingId,onEvent:event=>{
          if(gen!==s.liveGen)return;
          if(event.type==='started'){
            if(s.reconnecting){
              s.reconnecting=false;
              log('youdao.reconnected',{attempt:s.reconnects.length});
              emit({kind:'ready',reason:'youdao-reconnected'});
            }
          }else if(event.type==='partial'||event.type==='final'){
            const seg=Number(event.segId)||0;
            if(seg>s.maxSeg)s.maxSeg=seg;
            // Utterance numbers must stay unique across a reconnect. A server that numbers segments
            // from 0 would re-issue the number of the last final before the drop, and the panel keys
            // rows by `id:source:utterance`, so a row that already exists as `final` is dropped.
            if(s.segOffset+seg<=s.lastUtt)s.segOffset=s.lastUtt+1-seg;
            const utterance=s.segOffset+seg;
            s.lastUtt=utterance;
            const rawStart=Number(event.start)||0;
            const rawEnd=Number(event.end)||0;
            const absEnd=s.timeOffsetMs+rawEnd;
            if(absEnd>s.maxEndMs)s.maxEndMs=absEnd;
            // Youdao reports `bg`/`ed` in milliseconds; the store renders every row with the
            // same seconds-based clock as the local worker, so normalise here.
            emit({kind:event.type,source:'mic',utterance,text:event.text||'',
              start:(s.timeOffsetMs+rawStart)/1000,end:absEnd/1000,
              ...(event.translation?{translation:event.translation}:{}),...(event.type==='final'?{canonical:true}:{})});
          }else if(event.type==='error'){emit({kind:'error',text:event.text||'有道识别出错',code:event.code});}
          else if(event.type==='overtime'){emit({kind:'warning',reason:'youdao-overtime',text:'有道识别的可用时长即将用完'});}
          else if(event.type==='ended'){
            if(s.stopping||s.ended||s.abandoned){
              s.liveDone=true;clearTimeout(s.flush);maybeFinish();return;
            }
            const fatal=['yd-overtime','yd-quota','yd-auth','yd-no-session','yd-realtime-unavailable'].includes(event.code);
            const now=Date.now();
            s.reconnects=s.reconnects.filter(t=>now-t<60000);
            // The server can still drop a meeting socket mid-session (idle gap, network blip,
            // upstream 2103-2105). Reconnect seamlessly while keeping the capture worker alive,
            // unless the account is out of time/auth or reconnects keep failing immediately.
            if(!fatal&&s.reconnects.length<3){
              s.reconnects.push(now);
              s.reconnecting=true;
              // Hold on to the dropped socket: the meeting it created must be reused, not left.
              s.prevLive=s.live;
              s.live=null;
              s.segOffset+=s.maxSeg;
              s.maxSeg=0;
              s.timeOffsetMs=Math.max(s.maxEndMs,now-s.sessionStartAt);
              s.maxEndMs=s.timeOffsetMs;
              emit({kind:'warning',reason:'youdao-reconnecting',code:event.code||'yd-ended',text:'有道识别连接已断开，正在自动重连…'});
              void (async()=>{
                await new Promise(resolve=>setTimeout(resolve,500));
                if(s.stopping||s.ended||s.abandoned){s.reconnecting=false;s.liveDone=true;clearTimeout(s.flush);maybeFinish();return;}
                const nextGen=++s.liveGen;
                try{
                  const next=await connectLive(nextGen);
                  if(s.stopping||s.ended||s.abandoned||nextGen!==s.liveGen){
                    try{next?.stop();}catch{}
                    try{s.prevLive?.abandonMeeting?.();}catch{}
                    s.prevLive=null;
                    s.reconnecting=false;s.liveDone=true;clearTimeout(s.flush);maybeFinish();return;
                  }
                  if(!s.meetingId&&next?.meetingId)s.meetingId=next.meetingId;
                  // The new socket joined the same meeting, so the dropped one must not leave it.
                  try{s.prevLive?.releaseMeeting?.();}catch{}
                  s.prevLive=null;
                  s.live=next;
                  // Audio captured while the socket was down is still current: hand it over so a
                  // short network blip does not swallow the words spoken during it.
                  const buffered=s.pre;s.pre=[];s.preBytes=0;
                  for(const chunk of buffered)s.feed?.(chunk);
                }catch(error){
                  if(nextGen!==s.liveGen)return;
                  s.reconnecting=false;
                  s.liveDone=true;clearTimeout(s.flush);s.pre=[];s.preBytes=0;
                  try{s.prevLive?.abandonMeeting?.();}catch{}
                  s.prevLive=null;
                  log('youdao.reconnect-failed',{code:error?.code,message:String(error?.message||'').slice(0,120)});
                  emit({kind:'warning',reason:'youdao-upstream-ended',code:error?.code||event.code,text:error?.message?`有道识别已结束（${error.message}），请重新开始`:'有道识别连接已断开，请重新开始'});
                  this.stop({id:s.id,reason:'upstream'});
                  maybeFinish();
                }
              })().catch(()=>{});
              return;
            }
            s.liveDone=true;clearTimeout(s.flush);s.pre=[];s.preBytes=0;
            emit({kind:'warning',reason:'youdao-upstream-ended',code:event.code||'yd-ended',text:event.reason?`有道识别已结束（${event.reason}），请重新开始`:'有道识别连接已断开，请重新开始'});
            this.stop({id:s.id,reason:'upstream'});
            maybeFinish();
          }
        }});
      const connectLive=async(gen)=>{
        // Meeting mode keeps one interpretation session alive across silences. Without a meeting the
        // server treats the stream as a single utterance and ends it as soon as it hears nothing,
        // which is what stopped continuous recognition by itself mid-meeting.
        try{ return await openLive(true,gen); }
        catch(error){
          if(error?.code!=='yd-meeting') throw error;
          emit({kind:'warning',reason:'youdao-meeting-fallback',code:'yd-meeting',text:'有道会议模式不可用，已改用单句模式：长时间静音后识别会自动结束'});
          return await openLive(false,gen);
        }
      };
      try{
        s.live=await connectLive(++s.liveGen);
        // Meeting mode: remember the meeting so a reconnect continues it instead of creating another.
        if(!s.meetingId&&s.live?.meetingId)s.meetingId=s.live.meetingId;
      }catch(error){
        log('youdao.open-failed',{code:error?.code});
        // Capture already runs, so a rejected handshake must take the microphone down with it.
        s.abandoned=true;s.liveDone=true;clearTimeout(s.watchdog);
        try{s.child?.kill();}catch{}
        if(this.slots[slot]===s){this.slots[slot]=null;this.retired[slot]=s;}
        throw error;
      }
      clearTimeout(s.watchdog);
      // The panel may have been stopped or abandoned while the handshake was in flight.
      if(s.abandoned||s.stopping||this.slots[slot]!==s){try{s.live?.stop();}catch{}s.live=null;s.liveDone=true;return started;}
      // Hand the pre-roll over; the socket holds it until the server reports `started`.
      const buffered=s.pre;s.pre=[];s.preBytes=0;
      for(const chunk of buffered)s.feed?.(chunk);
      return started;
    })();
  }
  session(id){
    const all=[...Object.values(this.slots),...Object.values(this.retired)];
    const s=all.find(x=>x&&x.id===id);
    if(!s)throw Error('会话已结束');
    return s;
  }
  // A retired session is still pollable, but it can no longer be driven.
  liveSession(id){
    const s=this.session(id);
    if(!Object.values(this.slots).includes(s))throw Error('会话已结束');
    return s;
  }
  slotOf(s){return Object.keys(this.slots).find(k=>this.slots[k]===s);}
  heartbeat(id){const s=this.liveSession(id);s.lease=Date.now();return 'ok';}
  // Mid-session reconfigure: devices and/or the recognition language. The worker keeps the
  // session and its model, so swapping a headset mid-meeting costs a sub-second gap instead of
  // a restart, and the transcript keeps its utterance numbers.
  switch({id,...next}={}){
    const s=this.liveSession(id);
    if(s.stopping||s.abandoned)throw Error('会话正在停止');
    if(!s.child||!s.child.stdin.writable)throw Error('采集尚未就绪，请稍候再切换');
    if(s.engine==='youdao'&&next.language)throw Error('有道识别不支持录制中切换识别语言');
    if(s.engine==='youdao'&&next.model)throw Error('有道识别不支持录制中切换识别模型');
    const cmd={cmd:'reconfigure'};
    if(next.language){if(!['en','zh','auto'].includes(next.language))throw Error('不支持的识别语言');cmd.language=next.language;}
    if(next.model){if(!['auto','zipformer','english','sensevoice'].includes(next.model))throw Error('不支持的识别模型');cmd.model=next.model;}
    for(const key of ['mic','output'])if(next[key]!==undefined){
      if(next[key]&&!/^[a-f0-9]{64}$/.test(next[key]))throw Error('请选择有效的音频设备');
      cmd[key]=next[key]||'';
    }
    if(!cmd.mic&&!cmd.output&&!cmd.language&&!cmd.model)throw Error('请至少选择一个音频设备');
    s.child.stdin.write(JSON.stringify(cmd)+'\n');
    diagnostic('stream.switch',{session:id.slice(0,8),devices:!!(cmd.mic||cmd.output),language:cmd.language||null,model:cmd.model||null});
    return 'ok';
  }
  poll({id,after}){
    const s=this.session(id);
    const events=after<(s.events[0]?.seq??1)-1?[...s.snapshot.values(),...s.events.filter(e=>!['partial','correcting','final'].includes(e.kind))].filter(e=>e.seq>after).sort((a,b)=>a.seq-b.seq):s.events.filter(e=>e.seq>after);
    const result={events,levels:s.levels,ended:s.ended};
    if(s.ended){
      clearInterval(s.watch);clearTimeout(s.kill);s.kill=undefined;
      for(const k of Object.keys(this.slots))if(this.slots[k]===s)this.slots[k]=null;
      for(const k of Object.keys(this.retired))if(this.retired[k]===s)this.retired[k]=null;
    }
    return result;
  }
  stop({id,reason='user'}){
    // Only the live session can be stopped. A stop for an already retired id is a no-op so a
    // panel that is closing late does not fail on cleanup after the worker exited by itself.
    const s=[...Object.values(this.slots),...Object.values(this.retired)].find(x=>x&&x.id===id);
    if(!s||!Object.values(this.slots).includes(s))return true;
    const why=['user','unmount','lease-timeout','poll-error','dispose','upstream'].includes(reason)?reason:'user';
    const abandon=why==='unmount'||why==='lease-timeout'||why==='dispose';
    if(s.stopping){
      // A graceful stop is already in flight. If the UI has gone away meanwhile, escalate:
      // drop the grace timer and end the worker now, so abandoning the panel can never keep
      // the microphone open for the rest of the grace window.
      if(abandon){
        clearTimeout(s.kill);s.kill=undefined;
        diagnostic('stream.stop-escalated',{session:id.slice(0,8),reason:why});
        s.child.kill();
      }
      return true;
    }
    s.stopping=true;
    diagnostic('stream.stop',{session:id.slice(0,8),reason:why});
    // A Youdao handshake may still be waiting for its socket: nothing to stop yet, but mark the
    // session abandoned so the handshake cannot spawn a capture worker nobody owns afterwards.
    if(!s.child){clearTimeout(s.watchdog);s.watchdog=undefined;s.abandoned=true;try{s.live?.stop();}catch{}this.retired[this.slotOf(s)]=s;this.slots[this.slotOf(s)]=null;return true;}
    // Send the Youdao end marker first so the socket can flush its last final while audio stops.
    if(s.reconnecting&&!s.live){
      s.liveGen++;s.reconnecting=false;s.liveDone=true;
      // Nobody will re-join the parked meeting now, so leave it instead of leaking it.
      try{s.prevLive?.abandonMeeting?.();}catch{}
      s.prevLive=null;
    }
    try{s.live?.stop();}catch{}
    s.child.stdin.end('stop\n');
    if(abandon){
      // No UI is left to consume a final transcript: cancel the capture right away.
      s.child.kill();
    }else{
      // A UI is still there to consume the final transcript: let the worker flush, then
      // force-exit. Cancelling must never leave the microphone open indefinitely.
      s.kill=setTimeout(()=>{diagnostic('stream.stop-timeout',{session:id.slice(0,8)});s.child.kill();},STOP_GRACE_MS);
      s.kill.unref();
    }
    return true;
  }
  dispose(reason='host-dispose'){
    this.cancelSetup();
    const live=Object.values(this.slots).filter(Boolean);
    this.retired={local:null,youdao:null};
    if(!live.length)return;
    for(const s of live){
      diagnostic('stream.dispose',{session:s.id.slice(0,8),reason,leaseAgeMs:Date.now()-s.lease});
      s.abandoned=true;s.liveGen++;s.reconnecting=false;s.pre=[];s.preBytes=0;
      for(const k of Object.keys(this.slots))if(this.slots[k]===s)this.slots[k]=null;
      try{s.prevLive?.abandonMeeting?.();}catch{}s.prevLive=null;clearInterval(s.watch);clearTimeout(s.kill);clearTimeout(s.flush);clearTimeout(s.watchdog);s.kill=undefined;s.watchdog=undefined;try{(s.live?.exitNow||s.live?.stop)?.call(s.live);}catch{}s.child?.kill();
    }
  }
}
