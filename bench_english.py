"""Local-only streaming replay. No subtitle text, audio, paths or API requests in output.
Usage: eval-python bench_english.py FILE --start 60 --seconds 120 --engines ABC --repeats 3
Optional reference JSON: [{"start":0.5,"end":3.2,"text":"...","terms":["12"]}, ...]
Times are relative to the excerpt. Run each candidate with identical device/channel settings.
"""
import argparse, concurrent.futures, json, re, time
from pathlib import Path
from collections import deque
import av
import numpy as np
from stream_worker import recognizer, ROOT


def clip(path, start, seconds):
    with av.open(path) as c:
        audio = c.streams.audio[0]
        res = av.AudioResampler(format='s16', layout='mono', rate=16000)
        c.seek(int(start*1e6), backward=True)
        pieces=[]; count=0
        for frame in c.decode(audio):
            for out in res.resample(frame):
                pos=float(out.pts*out.time_base) if out.pts is not None else start+count/16000
                pcm=out.to_ndarray().ravel()[max(0,round((start-pos)*16000)):][:seconds*16000-count]
                if len(pcm): pieces.append(pcm);count+=len(pcm)
            if count>=seconds*16000:break
        if not pieces: raise ValueError('empty excerpt')
        return np.concatenate(pieces)


def words(t):return re.findall(r"[\w]+(?:'[\w]+)?",t.casefold())
def distance(a,b):
    row=list(range(len(b)+1))
    for i,x in enumerate(a,1):
        prev,row=row,[i]
        for j,y in enumerate(b,1):row.append(min(prev[j]+1,row[-1]+1,prev[j-1]+(x!=y)))
    return row[-1]

def evaluate(pcm,engine,channels,reference,pace):
    if engine=='C':
        from vosk import Model,KaldiRecognizer,SetLogLevel
        SetLogLevel(-1); model=Model(str(ROOT/'eval-models/vosk-model-small-en-us-0.15'))
        streams=[KaldiRecognizer(model,16000) for _ in range(channels)]
    else:
        model=recognizer();streams=[model.create_stream() for _ in range(channels)]
    if engine!='A':
        from faster_whisper import WhisperModel
        whisper=WhisperModel(str(ROOT/'eval-models/whisper'),device='cpu',compute_type='int8',cpu_threads=4,local_files_only=True)
    results=[[] for _ in streams]; partials=[[] for _ in streams]; buffers=[[] for _ in streams];pending=deque(); fallback=0; first=[False]*channels
    def refine(x):
        seg,_=whisper.transcribe(x,language='en',task='transcribe',beam_size=1,condition_on_previous_text=False,vad_filter=False)
        return ' '.join(s.text.strip() for s in seg),time.perf_counter()-origin
    origin=time.perf_counter();cpu=time.process_time(); errors=0
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        def collect(wait=False):
            nonlocal errors
            while pending and (wait or pending[0][0].done()):
                future,row=pending.popleft()
                try:
                    text,t=future.result()
                    if text:row.update(text=text,at=t)
                    else:errors+=1
                except Exception:errors+=1
        for offset in range(0,len(pcm)+1600,1600):
            t=min(len(pcm),offset+1600)/16000
            if pace:time.sleep(max(0,origin+t-time.perf_counter()))
            collect();x=pcm[offset:offset+1600];done=len(x)==0
            for i,s in enumerate(streams):
                # Identical PCM per channel intentionally stresses simultaneous endpoint refinement.
                buffers[i].append(x);forced=engine=='C' and len(buffers[i])>=160
                if engine=='C':
                    endpoint=done or s.AcceptWaveform(x.tobytes());endpoint=endpoint or forced
                    value=json.loads(s.FinalResult() if done or forced else s.Result() if endpoint else s.PartialResult());text=value.get('text',value.get('partial','')).strip()
                else:
                    s.accept_waveform(16000,x.astype(np.float32)/32768)
                    if done:s.accept_waveform(16000,np.zeros(8000,np.float32));s.input_finished()
                    while model.is_ready(s):model.decode_stream(s)
                    text=model.get_result(s).strip();endpoint=done or forced or model.is_endpoint(s)
                now=time.perf_counter()-origin
                if text and not first[i]:partials[i].append((t,now));first[i]=True
                if endpoint:
                    if text:
                        row=dict(text=text,end=t,at=now);results[i].append(row)
                        if engine!='A':
                            if len(pending)<4:pending.append((pool.submit(refine,np.concatenate(buffers[i]).astype(np.float32)/32768),row))
                            else:fallback+=1
                    buffers[i]=buffers[i][-3:] if not done else [];first[i]=False
                    if not done:
                        if engine=='C':s.Reset()
                        else:model.reset(s)
        collect(True)
    report=dict(engine=engine,channels=channels,excerpt_s=len(pcm)/16000,wall_s=round(time.perf_counter()-origin,2),cpu_s=round(time.process_time()-cpu,2),finals=[len(v) for v in results],fallback=fallback,refine_errors=errors)
    if reference:
        ref=words(' '.join(r['text'] for r in reference)); hyp=words(' '.join(r['text'] for r in results[0])); report['wer']=round(distance(ref,hyp)/max(1,len(ref)),4)
        report['terms_total']=sum(len(r.get('terms',[])) for r in reference); report['terms_present']=sum(' '.join(words(term)) in ' '.join(hyp) for r in reference for term in r.get('terms',[]))
        if pace:
            for name in ['partial','final']:
                delays=[]
                for r in reference:
                    if name=='partial':v=next((at-r['start'] for t,at in partials[0] if r['start']<=t<=r['end']),None)
                    else:v=next((x['at']-r['end'] for x in results[0] if r['end']-.1<=x['end']<=r['end']+2),None)
                    if v is not None:delays.append(max(0,v))
                report[name+'_matches']=len(delays)
                if delays:report[name+'_p50_p95_s']=np.percentile(delays,[50,95]).round(3).tolist()
    print(json.dumps(report),flush=True)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('file');p.add_argument('--start',type=float,default=60);p.add_argument('--seconds',type=int,default=120);p.add_argument('--engines',default='ABC');p.add_argument('--reference');p.add_argument('--repeats',type=int,default=1);p.add_argument('--channels',default='1,2');p.add_argument('--fast',action='store_true');a=p.parse_args()
    pcm=clip(a.file,a.start,a.seconds);ref=json.loads(Path(a.reference).read_text('utf-8')) if a.reference else []
    for engine in a.engines:
        for n in a.channels.split(','):
            for _ in range(a.repeats):evaluate(pcm,engine,int(n),ref,not a.fast)
