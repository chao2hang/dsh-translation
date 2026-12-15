"""English-only live drafts and bounded, background English acoustic correction."""
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from vosk import KaldiRecognizer, Model, SetLogLevel
from faster_whisper import WhisperModel

# A correction is only accepted when the audio can plausibly be speech and the decode is
# self-consistent. Silence, room noise and audio in another language make whisper answer with
# fluent sentences of its own instead ("Thanks for watching", "i love you"), and it happily
# transcribes 16 kHz Cantonese as English words. Rejecting the decode keeps the vosk draft and
# marks the row 快速定稿, which is visible in the panel; inventing text is not.
MIN_SECONDS = 0.3
MIN_RMS = 0.003
MAX_NO_SPEECH = 0.6
MIN_LOGPROB = -1.0
MAX_COMPRESSION = 2.4
# Whole outputs whisper produces for silence, music and video soundtracks, never meeting content.
BOILERPLATE = frozenset({
    'thanks for watching',
    'thank you for watching',
    'thank you for watching guys',
    'thank you so much for watching',
    'thank you very much for watching',
    'please subscribe',
    'subscribe to my channel',
    'have a nice day',
})
# Chinese boilerplate cannot survive the word-only normalization above, so it is matched raw.
HAN_BOILERPLATE = re.compile('请不吝点赞|字幕由|明镜与点点栏目|打赏支持|字幕志愿者')
STOPWORDS = frozenset("""
a an and are as at be been but by can did do does for from had has have he her here him his
how i if in into is it its just me my no not now of off on one or our out she so some that
the their them then there these they this those to too up us was we were what when where which
who why will with would yeah yes you your uh um oh okay ok well
""".split())
WORD = re.compile(r"[a-z']{3,}")

def _plain(text):
    """Lowercase words only, so punctuation and casing never decide a comparison."""
    return ' '.join(re.sub(r"[^a-z0-9']+", ' ', text.lower()).split())

def _boilerplate(text):
    return _plain(text) in BOILERPLATE or bool(HAN_BOILERPLATE.search(text))

def _loops(text):
    """True when the decode repeats itself: whisper's degradation mode on noise and wrong-language audio."""
    words = WORD.findall(text.lower()) or _plain(text).split()
    for size in (1, 2, 3, 4):
        index = 0
        while index + size <= len(words):
            unit, run, cursor = words[index:index + size], 1, index + size
            while cursor + size <= len(words) and words[cursor:cursor + size] == unit:
                run, cursor = run + 1, cursor + size
            if run >= 3:
                return True
            index = cursor if run > 1 else index + 1
    # A whole clause repeated inside one utterance: too long to be a real echo, so it is a loop.
    seen = set()
    for clause in re.split(r'[.?!;]', text):
        plain = ' '.join(WORD.findall(clause.lower()))
        if len(plain.split()) < 5:
            continue
        if plain in seen:
            return True
        seen.add(plain)
    return False

def _content(text):
    return {w for w in WORD.findall(text.lower()) if w not in STOPWORDS}

def _agrees(draft, text):
    """True unless a correction shares no content word with the draft it is correcting.

    A real correction keeps most of the draft's words. A hallucination produced from noise or
    from Cantonese audio shares none of them, so it is dropped and the draft stays visible.
    Drafts with fewer than three content words are exempt: too short to compare.
    """
    left = _content(draft)
    if len(left) < 3:
        return True
    return bool(left & _content(text))

class TermHints:
    def __init__(self, entries):
        self.rows = [(e, re.compile(r'(?<!\w)(?:'+'|'.join(re.escape(t) for t in [e['name'],*e['aliases']])+r')(?!\w)',re.I)) for e in entries]

    def select(self, draft):
        """Whisper hotwords: matched terms first, then up to 6 favorites on multi-word drafts.

        Favorites ("常用提示词") used to be injected on every utterance regardless of audio,
        which made whisper emit `JST, JST, PST, PST` on silence or Cantonese noise. Matched
        terms still lead, while non-trivial English drafts (>= 2 words) also receive up to 6
        favorite terms so whisper can rescue domain words that vosk misheard.
        """
        ranked=[]
        for e, pattern in self.rows:
            match=pattern.search(draft)
            if not match:continue
            # Longest match first, so `InCAM Pro` wins over the `InCAM` prefix of the same span.
            ranked.append((-len(match.group()),match.start(),e['name'],match.span()))
        chosen=[];spans=[];size=0;seen=set()
        for _,__,name,span in sorted(ranked):
            if any(span[0]<b and a<span[1] for a,b in spans):continue
            if size+len(name)+2>240:continue
            chosen.append(name);size+=len(name)+2;spans.append(span);seen.add(name.lower())
            if len(chosen)>=12:break
        if len(draft.split())>=2:
            extras=0
            for e,_ in self.rows:
                if not e.get('favorite'):continue
                name=e['name']
                if name.lower() in seen:continue
                if size+len(name)+2>240 or len(chosen)>=12 or extras>=6:break
                chosen.append(name);size+=len(name)+2;seen.add(name.lower());extras+=1
        return ', '.join(chosen) or None

def resample16k(samples, rate):
    """Resample mono float32 audio from `rate` to 16 kHz without deprecated stdlib audioop."""
    x = np.asarray(samples, dtype=np.float32)
    if rate == 16000 or not len(x):
        return x
    if rate % 16000 == 0:
        k = rate // 16000
        n = len(x) // k * k
        return x[:n].reshape(-1, k).mean(axis=1) if n else np.empty(0, np.float32)
    n = int(round(len(x) * 16000 / rate))
    if n <= 0:
        return np.empty(0, np.float32)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)


class EnglishASR:
    def __init__(self, root, emit, terms=()):
        SetLogLevel(-1)
        self.emit = emit
        self.terms = TermHints(terms)
        self.vosk = Model(str(root/'vosk-model-small-en-us-0.15'))
        threads = min(8, max(4, (os.cpu_count() or 4) // 2))
        self.whisper = WhisperModel(str(root/'whisper'),device='cpu',compute_type='int8',cpu_threads=threads,local_files_only=True)
        vad = root.parent / 'sensevoice' / 'models' / 'silero' / 'silero_vad.onnx'
        self.vad_model = str(vad) if vad.exists() else None
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.pending = []

    def make_vad(self):
        if not self.vad_model:
            return None
        import sherpa_onnx
        config = sherpa_onnx.VadModelConfig()
        config.silero_vad.model = self.vad_model
        config.silero_vad.threshold = 0.5
        config.silero_vad.min_silence_duration = 0.75
        config.silero_vad.min_speech_duration = 0.25
        config.silero_vad.max_speech_duration = 16
        config.sample_rate = 16000
        config.num_threads = 1
        return sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)

    def submit(self, row, pcm):
        self.drain()
        if len(self.pending) >= 4:
            if row['text']:
                self.emit('final', **row, fallback=True)
            return
        if row['text']:
            self.emit('correcting', **row)
        def refine():
            samples=np.frombuffer(pcm,dtype='<i2').astype(np.float32)/32768
            if samples.size < 16000*MIN_SECONDS:return ''
            if float(np.sqrt(np.mean(samples*samples))) < MIN_RMS:return ''
            return self.accept(samples,row['text'])
        self.pending.append((self.pool.submit(refine),row))

    def accept(self, samples, draft):
        """Whisper's text for this utterance, or '' when it cannot be trusted."""
        pad = np.zeros(int(0.1 * 16000), dtype=np.float32)
        padded = np.concatenate([pad, np.asarray(samples, dtype=np.float32), pad])
        seg,_=self.whisper.transcribe(padded,language='en',task='transcribe',beam_size=2,condition_on_previous_text=False,hotwords=self.terms.select(draft))
        kept=[s for s in seg if (s.no_speech_prob<=MAX_NO_SPEECH or s.avg_logprob>=MIN_LOGPROB) and s.compression_ratio<=MAX_COMPRESSION]
        text=' '.join(s.text.strip() for s in kept).strip()
        if not text:return ''
        if _boilerplate(text) or _loops(text):return ''
        if not _agrees(draft,text):
            confident=bool(kept) and len(_content(text))>=2 and all(s.no_speech_prob<=0.35 and s.avg_logprob>=-0.55 for s in kept)
            if not confident:return ''
        return text

    def drain(self,wait=False):
        while self.pending and (wait or self.pending[0][0].done()):
            fut,row=self.pending.pop(0)
            try: text=fut.result()
            except Exception: text=''
            final_text = text or row['text']
            if final_text:
                self.emit('final',**{**row,'text':final_text},fallback=not bool(text))

    def close(self):
        try:self.drain(True)
        finally:self.pool.shutdown()

class EnglishLane:
    def __init__(self, pipeline,source):
        self.pipe=pipeline;self.source=source;self.rec=KaldiRecognizer(pipeline.vosk,16000)
        self.vad=pipeline.make_vad()
        self.buf=bytearray();self.number=1;self.prev='';self.draft_prefix='';self.start=None
        self.base=None;self.fed=0

    def feed(self,rate,samples,now,finish=False):
        x16 = resample16k(samples, rate)
        pcm = (np.clip(x16, -1, 1) * 32767).astype('<i2').tobytes() if len(x16) else b''
        if self.vad is None:
            self._feed_vosk(pcm, now, finish)
            return
        if self.base is None:
            self.base = now
        if len(x16):
            self.vad.accept_waveform(x16)
            self.fed += len(x16)
            if self.rec.AcceptWaveform(pcm):
                chunk_text = json.loads(self.rec.Result()).get('text', '').strip()
                if chunk_text:
                    self.draft_prefix = f'{self.draft_prefix} {chunk_text}'.strip()
                self.rec.Reset()
        if finish:
            self.vad.flush()
        drained = False
        while not self.vad.empty():
            drained = True
            segment = self.vad.front
            seg_samples = np.asarray(segment.samples, dtype=np.float32)
            self.vad.pop()
            length = len(seg_samples) / 16000
            tail = json.loads(self.rec.FinalResult()).get('text', '').strip()
            draft = f'{self.draft_prefix} {tail}'.strip() or self.prev
            self.draft_prefix = ''
            self.prev = ''
            self.rec.Reset()
            self.start = None
            if length < MIN_SECONDS:
                continue
            end = self.base + max(0.0, self.fed / 16000 - 0.75)
            row = dict(source=self.source, utterance=self.number, start=max(self.base, end - length), end=end, text=draft)
            seg_pcm = (np.clip(seg_samples, -1, 1) * 32767).astype('<i2').tobytes()
            self.pipe.submit(row, seg_pcm)
            self.number += 1
        if not finish and not drained:
            tail = json.loads(self.rec.PartialResult()).get('partial', '').strip()
            text = f'{self.draft_prefix} {tail}'.strip()
            if text and self.start is None:
                self.start = now
            if text and text != self.prev:
                self.prev = text
                self.pipe.emit('partial', source=self.source, utterance=self.number, start=self.start or now, end=now, text=text)

    def _feed_vosk(self, pcm, now, finish):
        self.buf.extend(pcm)
        endpoint=bool(pcm and self.rec.AcceptWaveform(pcm)); forced=len(self.buf)>=16000*2*16
        end=endpoint or finish or forced
        raw=self.rec.Result() if endpoint else self.rec.FinalResult() if end else self.rec.PartialResult()
        text=json.loads(raw).get('text' if end else 'partial','').strip()
        if text and self.start is None:self.start=now
        row=dict(source=self.source,utterance=self.number,start=self.start or now,end=now,text=text)
        if end:
            if text or self.prev:
                row['text']=text or self.prev;self.pipe.submit(row,bytes(self.buf));self.number+=1
            self.buf.clear();self.prev='';self.start=None;self.rec.Reset()
        elif text and text!=self.prev:
            self.prev=text;self.pipe.emit('partial',**row)
