import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTranscript, rowSeconds } from '../src/client/export.mjs';

const rows = [
  { kind: 'partial', source: 'mic', start: 0.5, text: 'ignore me' },
  { kind: 'final', source: 'mic', start: 1.25, end: 3.5, text: 'Hello world', dst: '你好世界' },
  { kind: 'final', source: 'output', start: 65.0, text: 'Next line' },
];

test('formatTranscript exports txt, markdown, and srt for final rows only', () => {
  const txt = formatTranscript(rows, 'txt');
  assert.match(txt, /\[1\.3s 我的麦克风\] Hello world\n你好世界/);
  assert.doesNotMatch(txt, /ignore me/);

  const md = formatTranscript(rows, 'md');
  assert.match(md, /^# 会议记录\n\n### 1\.3s · 我的麦克风\nHello world\n\n> 你好世界/);

  const srt = formatTranscript(rows, 'srt');
  assert.match(srt, /^1\n00:00:01,250 --> 00:00:03,500\nHello world\n你好世界/);
  assert.match(srt, /2\n00:01:05,000 --> 00:01:08,000\nNext line$/);
});

test('rows without timing export instead of throwing', () => {
  // Youdao finals carry no `start` when the host fails to normalise `bg`; before this guard
  // `r.start.toFixed(1)` threw and the export (and the panel that calls it) went blank.
  const untimed = [
    { kind: 'final', source: 'mic', text: 'Hello team', dst: '你好团队' },
    { kind: 'final', source: 'mic', text: 'No clock', start: undefined, dst: '' },
  ];
  assert.equal(rowSeconds(untimed[0]), 0);
  assert.match(formatTranscript(untimed, 'txt'), /\[0\.0s 我的麦克风\] Hello team/);
  assert.match(formatTranscript(untimed, 'md'), /### 0\.0s · 我的麦克风/);
  const srt = formatTranscript(untimed, 'srt');
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:03,000\nHello team/);
  assert.match(srt, /2\n00:00:00,000 --> 00:00:03,000\nNo clock/);
  assert.equal(rowSeconds({ kind: 'final', start: 5.4 }), 5.4);
  assert.equal(rowSeconds({ kind: 'final', start: -2 }), 0);
});
