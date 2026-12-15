"""Local streaming ASR. stdout is JSONL; never log PCM, credentials or diagnostics there."""
import hashlib
import json
import os
import queue
import sys
import threading
import time
import wave
from pathlib import Path

import numpy as np
import pyaudiowpatch as pa

ROOT = Path.home() / '.dsh/translator'
MODEL = ROOT / 'stream-model-98590b7ed6443e77b714204da2757d75e1a642f4'
# Offline Cantonese/mixed model plus the VAD that splits it into sentences.
SENSEVOICE = ROOT / 'sensevoice/models'

def sensevoice_ready():
    return ((SENSEVOICE/'sensevoice-onnx/model.int8.onnx').exists()
            and (SENSEVOICE/'sensevoice-onnx/tokens.txt').exists()
            and (SENSEVOICE/'silero/silero_vad.onnx').exists())

def emit(kind, **data):
    print(json.dumps(dict(kind=kind, **data), ensure_ascii=True), flush=True)

def recognizer():
    import sherpa_onnx
    if not (MODEL / 'READY').exists():
        raise ValueError('请先运行 setup-stream.ps1 安装实时模型')
    return sherpa_onnx.OnlineRecognizer.from_transducer(tokens=str(MODEL/'tokens.txt'),
        encoder=str(MODEL/'encoder-epoch-99-avg-1.int8.onnx'), decoder=str(MODEL/'decoder-epoch-99-avg-1.onnx'),
        joiner=str(MODEL/'joiner-epoch-99-avg-1.int8.onnx'), enable_endpoint_detection=True,
        # Allow brief hesitation in English clauses; cap long uninterrupted turns.
        rule2_min_trailing_silence=0.95, rule3_min_utterance_length=16)

def build_recognizer(model, language, terms):
    """Picks the local model: (pipeline, lane_class, bilingual_rec, name).

    `model` is the user's explicit choice; `auto` follows the translation direction's source
    language, which is what the UI offered before a model picker existed. Kept apart from `run`
    because a mid-session model or language switch rebuilds exactly this.
    """
    if model == 'english' or (model == 'auto' and language == 'en'):
        from english_asr import EnglishASR, EnglishLane
        return EnglishASR(ROOT/'eval-models', emit, terms), EnglishLane, None, 'english'
    if model == 'sensevoice' and not sensevoice_ready():
        raise ValueError('粤语/多语种模型未安装，请运行 setup-sensevoice.ps1')
    if model == 'sensevoice' or (model == 'auto' and language == 'auto' and sensevoice_ready()):
        # Cantonese and mixed meetings: the bilingual zipformer is trained on Mandarin and
        # English, so Cantonese speech came back as unrelated characters. SenseVoice tags each
        # segment zh/yue/en itself; the zipformer stays as the fallback without the model.
        from sensevoice_asr import SenseVoiceASR, SenseVoiceLane
        return SenseVoiceASR(SENSEVOICE, emit, terms), SenseVoiceLane, None, 'sensevoice'
    return None, None, recognizer(), 'zipformer'

def open_inputs(audio, config, pipeline, lane_class, bilingual_rec):
    """Opens one WASAPI input per requested source; used both at start and on a device switch."""
    rows = devices(audio)
    opened = {}
    try:
        for source, key in config.items():
            if source not in ('mic', 'output'): raise ValueError('未知音源')
            d = next((d for meta, d in rows if meta['source'] == source and meta['id'] == key), None)
            if d is None: raise ValueError('所选设备已变更，请刷新列表')
            rate, channels = int(d['defaultSampleRate']), int(d['maxInputChannels'])
            q, overflow = queue.Queue(30), threading.Event()
            def callback(data, frames, timing, status, q=q, overflow=overflow):
                if status: overflow.set()
                try: q.put_nowait((time.monotonic(), data))
                except queue.Full: overflow.set()
                return (None, pa.paContinue)
            stream = audio.open(format=pa.paInt16, channels=channels, rate=rate, input=True,
                input_device_index=d['index'], frames_per_buffer=rate//10, stream_callback=callback, start=False)
            dec = lane_class(pipeline, source) if pipeline else Decoder(bilingual_rec, source) if bilingual_rec else None
            opened[source] = [stream, q, overflow, rate, channels, dec]
    except Exception:
        # A failed switch must not strand a half-open capture stream on the live session.
        for v in opened.values():
            try: v[0].close()
            except Exception: pass
        raise
    return opened

def flush_inputs(inputs, origin, last_frame, numbers):
    """Closes each in-flight sentence, recording the next utterance number per source.

    Queued frames are transcribed first: the loop is blocked while a new model loads, and audio
    captured during those seconds belongs to the old model's session, not the new one. The
    counters outlive the streams: a source switched away and back must not restart at 1, or the
    transcript would overwrite sentences already on screen.
    """
    for k, v in inputs.items():
        stream, q, _, rate, channels, dec = v
        if dec is None: continue
        while True:
            try: stamp, raw = q.get_nowait()
            except queue.Empty: break
            last_frame[k] = stamp
            x = np.frombuffer(raw, dtype='<i2').reshape(-1, channels).mean(axis=1, dtype=np.float32)/32768
            dec.feed(rate, x, stamp-origin)
        dec.feed(rate, np.empty(0, np.float32), last_frame.get(k, time.monotonic()-origin), True)
        numbers[k] = dec.number

class Decoder:
    def __init__(self, rec, source):
        self.rec, self.source, self.stream = rec, source, rec.create_stream()
        self.text, self.number, self.start = '', 1, None

    def feed(self, rate, samples, now, finish=False):
        # Sherpa's OnlineStream keeps its resampler state between accepts.
        if len(samples):
            self.stream.accept_waveform(rate, samples)
        if finish:
            self.stream.accept_waveform(rate, np.zeros(rate//2, dtype=np.float32))
            self.stream.input_finished()
        while self.rec.is_ready(self.stream):
            self.rec.decode_stream(self.stream)
        text = self.rec.get_result(self.stream).strip()
        endpoint = finish or self.rec.is_endpoint(self.stream)
        if text and (text != self.text or endpoint):
            if self.start is None:
                self.start = now
            emit('final' if endpoint else 'partial', source=self.source, utterance=self.number,
                 start=self.start, end=now, text=text)
        self.text = text
        if endpoint:
            if text: self.number += 1
            self.start, self.text = None, ''
            if not finish: self.rec.reset(self.stream)

def pcm16(x, rate):
    """Mono float samples at `rate` to 16 kHz little-endian int16, as the Youdao socket expects."""
    if rate != 16000:
        if rate % 16000 == 0:
            k = rate // 16000
            n = len(x) // k * k
            x = x[:n].reshape(-1, k).mean(axis=1) if n else np.empty(0, np.float32)
        else:
            n = int(round(len(x) * 16000 / rate))
            x = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32) if n else np.empty(0, np.float32)
    return (np.clip(x, -1, 1) * 32767).astype('<i2').tobytes()

def devices(audio):
    rows, seen = [], {}
    api = audio.get_host_api_info_by_type(pa.paWASAPI)['index']
    for i in range(audio.get_device_count()):
        d = audio.get_device_info_by_index(i)
        if d['hostApi'] != api or not d['maxInputChannels']: continue
        source = 'output' if d.get('isLoopbackDevice') else 'mic'
        # The PortAudio index shifts whenever a device is plugged in, removed or re-paired, so it
        # must stay out of the id: a saved choice has to survive someone plugging in a headset
        # mid-meeting. Only devices whose name and rate collide fall back to a counter.
        base = f"{source}:{d['name']}:{d['defaultSampleRate']}"
        seen[base] = seen.get(base, 0) + 1
        key = hashlib.sha256((base if seen[base] == 1 else f'{base}:{seen[base]}').encode()).hexdigest()
        rows.append((dict(id=key, source=source, name=d['name']), d))
    return rows

def run(config):
    preview = config.pop('preview', False)
    language = config.pop('language', 'en')
    model = config.pop('model', 'auto')
    if model not in ('auto', 'zipformer', 'english', 'sensevoice'): model = 'auto'
    engine = config.pop('engine', 'local')
    sources = {k: v for k, v in config.items() if k in ('mic', 'output')}
    terms = json.loads(sys.stdin.buffer.readline().decode('utf-8'))['terms']
    # Privacy: watch for stop before loading any model, so a session cancelled while the UI
    # still says "loading" never starts capture. The lines after the first are mid-session
    # commands ({"cmd":"reconfigure",...}), which keep the running session alive.
    stop = threading.Event()
    commands = queue.Queue()
    def control():
        for line in sys.stdin.buffer:
            line = line.strip()
            if not line: continue
            if line == b'stop': break
            try: commands.put(json.loads(line))
            except ValueError: continue
        stop.set()
    threading.Thread(target=control, daemon=True).start()
    if stop.is_set():
        emit('ended'); return
    pipeline = None
    bilingual_rec = None
    lane_class = None
    model_name = 'zipformer'
    # Youdao mode only captures: the PCM goes out on fd 3 and the host signs it into the
    # realtime socket, which needs no local model at all.
    pcm_out = os.fdopen(3, 'wb', buffering=0) if engine == 'youdao' else None
    if not preview and engine != 'youdao':
        pipeline, lane_class, bilingual_rec, model_name = build_recognizer(model, language, terms)
    if stop.is_set():
        if pipeline: pipeline.close()
        emit('ended'); return
    # The Youdao socket is mono; the host asks for the microphone when it can, then system audio.
    forward = 'mic' if 'mic' in sources else 'output'
    with pa.PyAudio() as audio:
        inputs = {}
        try:
            inputs = open_inputs(audio, sources, pipeline, lane_class, bilingual_rec)
            origin = time.monotonic()
            # Last gate before capture: models may have loaded slowly while a stop arrived.
            cancelled = stop.is_set()
            if not cancelled:
                for v in inputs.values(): v[0].start_stream()
                emit('ready', model=model_name)
            last_frame = {k: origin for k in inputs}
            numbers = {}
            closing = cancelled
            while inputs:
                if cancelled: break
                if stop.is_set() and not closing:
                    closing = True
                    for v in inputs.values():
                        if v[0].is_active(): v[0].stop_stream()
                # Mid-session reconfiguration: swap devices and/or the recognizer without
                # tearing the session down, so a headset change or a language change keeps the
                # session id, the utterance numbers and the translation queue intact.
                try: cmd = commands.get_nowait()
                except queue.Empty: cmd = None
                if cmd and not closing:
                    try:
                        swap_lang = cmd.get('language') if engine != 'youdao' and not preview and cmd.get('language') else None
                        swap_lang = swap_lang if swap_lang != language else None
                        swap_model = cmd.get('model') if engine != 'youdao' and not preview and cmd.get('model') else None
                        swap_model = swap_model if swap_model != model else None
                        wanted = {k: cmd.get(k) for k in ('mic', 'output') if cmd.get(k)}
                        swap_devices = wanted if wanted and wanted != sources else None
                        if swap_lang or swap_model or swap_devices:
                            # Build first, tear down second: a missing model or a device that
                            # vanished between listing and switching must not kill the session.
                            new_pipeline = new_lane_class = new_rec = None
                            new_name = 'zipformer'
                            if swap_lang or swap_model:
                                new_pipeline, new_lane_class, new_rec, new_name = build_recognizer(swap_model or model, swap_lang or language, terms)
                            new_inputs = (open_inputs(audio, swap_devices,
                                new_pipeline if (swap_lang or swap_model) else pipeline,
                                new_lane_class if (swap_lang or swap_model) else lane_class,
                                new_rec if (swap_lang or swap_model) else bilingual_rec) if swap_devices else None)
                            # Flush what the old model heard, and carry each source's utterance
                            # counter over: the transcript keys rows by it, so restarting at 1
                            # would collide with sentences already on screen and drop them.
                            flush_inputs(inputs, origin, last_frame, numbers)
                            if swap_lang or swap_model:
                                if pipeline: pipeline.drain(); pipeline.close()
                                pipeline, lane_class, bilingual_rec, model_name = new_pipeline, new_lane_class, new_rec, new_name
                                language = swap_lang or language
                                model = swap_model or model
                                for k, v in inputs.items():
                                    v[5] = lane_class(pipeline, k) if pipeline else Decoder(bilingual_rec, k) if bilingual_rec else None
                                    if v[5] is not None: v[5].number = numbers.get(k, 1)
                                emit('warning', text='识别模型已切换：' + {'english': '英文', 'zipformer': '中英双语', 'sensevoice': '粤语/多语种'}.get(model_name, model_name))
                            if swap_devices:
                                for v in inputs.values():
                                    try:
                                        if v[0].is_active(): v[0].stop_stream()
                                        v[0].close()
                                    except Exception: pass
                                if pipeline: pipeline.drain()
                                inputs = new_inputs
                                sources = swap_devices
                                forward = 'mic' if 'mic' in sources else 'output'
                                last_frame = {}
                                for k, v in inputs.items():
                                    if v[5] is not None: v[5].number = numbers.get(k, 1)
                                    v[0].start_stream(); last_frame[k] = time.monotonic()
                                emit('warning', text='音频设备已切换')
                    except Exception as exc:
                        emit('warning', text=f'切换失败：{exc}')
                progress = False
                for source,(s,q,overflow,rate,ch,dec) in list(inputs.items()):
                    if overflow.is_set():
                        overflow.clear(); emit('warning',source=source,text='采集过载，此处音频可能不完整',end=time.monotonic()-origin)
                    try: stamp,raw = q.get_nowait()
                    except queue.Empty:
                        if closing or not s.is_active():
                            if dec:
                                dec.feed(rate,np.empty(0,np.float32),time.monotonic()-origin,True)
                                numbers[source] = dec.number
                            if not closing: emit('warning',source=source,text='设备已中断')
                            del inputs[source]
                        elif source == 'output' and time.monotonic()-last_frame[source] >= .2:
                            # Inactive WASAPI render endpoints may deliver no callbacks during silence.
                            last_frame[source] += .1
                            emit('level',source=source,value=0)
                            zero = np.zeros(rate//10,np.float32)
                            if pcm_out is not None and source == forward:
                                try: pcm_out.write(pcm16(zero, rate))
                                except OSError: pcm_out = None
                            if dec: dec.feed(rate,zero,last_frame[source]-origin)
                        continue
                    progress = True
                    last_frame[source] = stamp
                    x = np.frombuffer(raw,dtype='<i2').reshape(-1,ch).mean(axis=1,dtype=np.float32)/32768
                    emit('level',source=source,value=float(np.sqrt(np.mean(x*x))))
                    if pcm_out is not None and source == forward:
                        try: pcm_out.write(pcm16(x, rate))
                        except OSError: pcm_out = None
                    if dec: dec.feed(rate,x,stamp-origin)
                if pipeline: pipeline.drain()
                if not progress: time.sleep(.01)
        finally:
            for v in inputs.values():
                try: v[0].close()
                except Exception: pass
            if pipeline: pipeline.close()
    emit('ended')

if __name__ == '__main__':
    try:
        if sys.argv[1]=='devices':
            with pa.PyAudio() as audio: print(json.dumps([m for m,d in devices(audio)]))
        elif sys.argv[1]=='fixture':
            rec=recognizer(); files=[wave.open(p) for p in sys.argv[2:]]
            dec=[Decoder(rec,k) for k in ('mic','output')]; elapsed=[0.,0.]
            while any(files):
                for i,f in enumerate(files):
                    if not f: continue
                    rate=f.getframerate(); raw=f.readframes(rate//10); elapsed[i]+=len(raw)/(2*rate)
                    dec[i].feed(rate,np.frombuffer(raw,dtype='<i2').astype(np.float32)/32768,elapsed[i],not raw)
                    if not raw: f.close(); files[i]=None
        elif sys.argv[1]=='fixture-sensevoice':
            # Same incremental feeding as `fixture`, through the VAD + SenseVoice lane, so the
            # Cantonese path can be checked without a live device.
            from sensevoice_asr import SenseVoiceASR, SenseVoiceLane
            pipe=SenseVoiceASR(SENSEVOICE,emit)
            files=[wave.open(p) for p in sys.argv[2:]]
            dec=[SenseVoiceLane(pipe,k) for k in ('mic','output')]; elapsed=[0.,0.]
            while any(files):
                for i,f in enumerate(files):
                    if not f: continue
                    rate=f.getframerate(); raw=f.readframes(rate//10); elapsed[i]+=len(raw)/(2*rate)
                    dec[i].feed(rate,np.frombuffer(raw,dtype='<i2').astype(np.float32)/32768,elapsed[i],not raw)
                    if not raw: f.close(); files[i]=None
                pipe.drain()
            pipe.close()
        else: run(json.loads(sys.argv[2]))
    except Exception as exc:
        import traceback
        frame = traceback.extract_tb(exc.__traceback__)[-1]
        emit('error', text=str(exc), exception=type(exc).__name__, line=frame.lineno)
        sys.stdout.flush()
        # Skip interpreter finalization: the daemon control thread may still hold the
        # stdin buffer lock and CPython aborts with `_enter_buffered_busy` otherwise.
        os._exit(1)
    sys.stdout.flush()
    os._exit(0)
