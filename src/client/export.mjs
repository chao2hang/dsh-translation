/* Youdao finals may arrive without timing; exporting must not throw on a missing clock. */
export function rowSeconds(row) {
  const value = Number(row?.start);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

const clock = (row) => `${rowSeconds(row).toFixed(1)}s`;

function srtTimestamp(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

export function formatTranscript(rows, format = 'txt') {
  const finals = rows.filter((r) => r.kind === 'final');
  if (format === 'md') {
    return (
      '# 会议记录\n\n' +
      finals
        .map((r) => {
          const who = r.source === 'mic' ? '我的麦克风' : '系统声音';
          return `### ${clock(r)} · ${who}\n${r.text}${r.dst ? `\n\n> ${r.dst}` : ''}`;
        })
        .join('\n\n')
    );
  }
  if (format === 'srt') {
    return finals
      .map((r, i) => {
        const startSec = rowSeconds(r);
        const start = srtTimestamp(startSec);
        const endSec = Number.isFinite(Number(r.end)) && Number(r.end) > startSec ? Number(r.end) : startSec + 3;
        const end = srtTimestamp(endSec);
        return `${i + 1}\n${start} --> ${end}\n${r.text}${r.dst ? `\n${r.dst}` : ''}`;
      })
      .join('\n\n');
  }
  return finals
    .map((r) => `[${clock(r)} ${r.source === 'mic' ? '我的麦克风' : '系统声音'}] ${r.text}\n${r.dst || ''}`)
    .join('\n\n');
}
