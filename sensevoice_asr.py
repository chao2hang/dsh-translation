"""Cantonese / mixed-language recognition with SenseVoice and silero VAD.

SenseVoice is an offline model: it scores a whole utterance instead of extending a
streaming hypothesis. Live captions therefore come from silero VAD, which emits a
segment when it hears trailing silence; that segment is decoded and finalized. While a
segment is still being spoken it is re-decoded from its beginning every second or so and
shown as a draft, which is what the English path does with vosk.

The model is multilingual (zh, yue, en, ja, ko) and picks the language per segment, which
is what a meeting that switches between Cantonese and English needs. Forcing one language
hurts the sentences spoken in the other.
"""
import re

import numpy as np

RATE = 16000
# Trailing silence that ends a sentence. Shorter keeps captions responsive but cuts
# speakers who pause mid-thought; 0.8 s avoids splitting mid-clause fragments while staying responsive.
SILENCE_TAIL = 0.8
MAX_SPEECH_SECONDS = 20
MIN_SEGMENT_SECONDS = 0.3
# A live draft needs enough audio to be worth decoding; below this it is all noise.
MIN_DRAFT_SECONDS = 0.8
DRAFT_INTERVAL_SECONDS = 1.2
# The VAD cuts exactly at speech onset, and a segment that starts mid-phoneme makes the
# model mis-tag the language (a Chinese sentence came back as Japanese kana). A short
# silence on each side fixes the language ID; 0.1 s is enough and leaves the first word
# intact, which a longer pad starts clipping.
PAD_SECONDS = 0.1
# Segments waiting for the recognizer. Beyond this the meeting is outrunning the CPU and
# dropping a sentence is better than falling minutes behind.
MAX_PENDING = 6

# Subtitles and video soundtracks that a meeting never says; SenseVoice is far less
# hallucination-prone than whisper but a mis-triggered VAD segment can still produce these.
BOILERPLATE = re.compile(
    '请不吝点赞|字幕由|明镜与点点栏目|打赏支持|字幕志愿者|thanks for watching|thank you for watching|please subscribe',
    re.I)
LOOP = re.compile(r'(.)\1{9,}')


def clean(text):
    """The usable part of a decode, or '' when there is nothing to show."""
    text = ' '.join(text.split())
    # Kana and hangul count as readable: the model can legitimately tag a segment ja or ko,
    # and dropping that text would hide a real sentence. The regex is only here to throw
    # away decodes of noise, which come back as punctuation or lone symbols.
    if not text or not re.search(r'[0-9a-z\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]', text, re.I):
        return ''
    if BOILERPLATE.search(text) or LOOP.search(text):
        return ''
    return text


class SenseVoiceASR:
    """One recognizer shared by every lane; every decode runs on the same worker."""

    def __init__(self, root, emit, terms=()):
        import sherpa_onnx
        model = root / 'sensevoice-onnx' / 'model.int8.onnx'
        tokens = root / 'sensevoice-onnx' / 'tokens.txt'
        if not (model.exists() and tokens.exists()):
            raise ValueError('请先运行 setup-sensevoice.ps1 安装粤语识别模型')
        # `terms` is accepted for symmetry with EnglishASR: SenseVoice has no hotword input,
        # and the glossary is applied to finals by the host anyway.
        self.root = root
        self.emit = emit
        # 'auto' rather than 'yue': the model tags each segment itself, so the English
        # sentences inside a Cantonese meeting keep their own language.
        self.rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(model), tokens=str(tokens), num_threads=2, use_itn=True,
            language='auto')
        # Single worker: sherpa's recognizer is not documented as thread-safe across
        # streams, and one worker keeps finals in utterance order.
        from concurrent.futures import ThreadPoolExecutor
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.pending = []
        self.drafting = False

    def vad(self):
        import sherpa_onnx
        config = sherpa_onnx.VadModelConfig()
        config.silero_vad.model = str(self.root / 'silero' / 'silero_vad.onnx')
        config.silero_vad.threshold = 0.5
        config.silero_vad.min_silence_duration = SILENCE_TAIL
        config.silero_vad.min_speech_duration = 0.25
        config.silero_vad.max_speech_duration = MAX_SPEECH_SECONDS
        config.sample_rate = RATE
        config.num_threads = 1
        return sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)

    def text(self, samples):
        pad = np.zeros(int(PAD_SECONDS * RATE), dtype=np.float32)
        samples = np.concatenate([pad, np.asarray(samples, dtype=np.float32), pad])
        stream = self.rec.create_stream()
        stream.accept_waveform(RATE, samples)
        self.rec.decode_stream(stream)
        return clean(stream.result.text)

    def submit(self, row, samples):
        self.drain()
        if len(self.pending) >= MAX_PENDING:
            self.emit('warning', source=row['source'], end=row['end'],
                      text='识别跟不上语速，已跳过一句')
            return
        self.pending.append((self.pool.submit(self.text, samples), row))

    def draft(self, row, samples, stale):
        """Decode the speech so far, unless a final is queued or the segment already ended."""
        if self.pending or self.drafting:
            return
        self.drafting = True

        def run():
            try:
                text = self.text(samples)
            except Exception:
                text = ''
            finally:
                self.drafting = False
            if text and not stale():
                self.emit('partial', **row, text=text)

        self.pool.submit(run)

    def drain(self, wait=False):
        while self.pending and (wait or self.pending[0][0].done()):
            future, row = self.pending.pop(0)
            try:
                text = future.result()
            except Exception:
                text = ''
            # A VAD segment that decodes to nothing was noise or a cough: no row is better
            # than an empty one, and the utterance number is simply skipped.
            if text:
                self.emit('final', **row, text=text)

    def close(self):
        try:
            self.drain(True)
        finally:
            self.pool.shutdown()


class SenseVoiceLane:
    def __init__(self, engine, source):
        self.engine, self.source = engine, source
        self.vad = engine.vad()
        self.number = 1
        self.closed = False
        self.base = None       # session seconds of the first sample fed here
        self.fed = 0           # samples accepted at 16 kHz
        self.last_draft = 0.0  # fed seconds when the last draft was requested

    def _resample16k(self, rate, samples):
        x = np.asarray(samples, dtype=np.float32)
        if rate == RATE or not len(x):
            return x
        if rate % RATE == 0:
            k = rate // RATE
            n = len(x) // k * k
            return x[:n].reshape(-1, k).mean(axis=1) if n else np.empty(0, np.float32)
        n = int(round(len(x) * RATE / rate))
        if n <= 0:
            return np.empty(0, np.float32)
        return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)

    def feed(self, rate, samples, now, finish=False):
        if self.base is None:
            self.base = now
        x16 = self._resample16k(rate, samples)
        if len(x16):
            self.vad.accept_waveform(x16)
            self.fed += len(x16)
        self._segments()
        if finish:
            self.vad.flush()
            self._segments()
            self.closed = True
            return
        if not self.vad.is_speech_detected():
            return
        speech = np.asarray(self.vad.current_segment.samples, dtype=np.float32)
        elapsed = self.fed / RATE
        if len(speech) < RATE * MIN_DRAFT_SECONDS or elapsed - self.last_draft < DRAFT_INTERVAL_SECONDS:
            return
        self.last_draft = elapsed
        start = max(self.base, self.base + elapsed - len(speech) / RATE)
        self.engine.draft(dict(source=self.source, utterance=self.number, start=start,
                               end=self.base + elapsed), speech, self._stale(self.number))

    def _stale(self, number):
        return lambda: self.closed or self.number != number

    def _segments(self):
        while not self.vad.empty():
            segment = self.vad.front
            samples = np.asarray(segment.samples, dtype=np.float32)
            self.vad.pop()
            length = len(samples) / RATE
            if length < MIN_SEGMENT_SECONDS:
                continue
            # The segment was popped SILENCE_TAIL after the speech ended, so the pop time
            # minus that trailing silence is the sentence's end. Deriving both ends from
            # the audio clock keeps timestamps right without trusting the VAD's buffer
            # offset, which slides on long sessions.
            end = self.base + max(0.0, self.fed / RATE - SILENCE_TAIL)
            row = dict(source=self.source, utterance=self.number,
                       start=max(self.base, end - length), end=end)
            self.number += 1
            self.engine.submit(row, samples)
