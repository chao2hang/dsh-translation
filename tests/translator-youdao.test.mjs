import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createServer as createTcpServer} from 'node:net';
import {md5, parseEvents, pointSigned, readClientCredentials, realtimeLanguage, signedParams, upstreamText} from '../youdao.mjs';

test('signatures keep the two Youdao schemes apart', () => {
  // luna (translate_llm) signs every non-empty field, so pointParam lists the given fields plus key.
  const luna = signedParams({to: 'zh-CHS', from: 'en', i: 'hi', appVersion: '11.3.30.0', unused: ''}, 'secret');
  assert.equal(luna.pointParam, 'appVersion,from,i,to,key');
  assert.equal(luna.unused, undefined);
  assert.equal(luna.sign, md5('appVersion=11.3.30.0&from=en&i=hi&to=zh-CHS&key=secret'));

  // tongchuan (/user/info) signs only the whitelisted pointParam fields, whatever else is in the map.
  const params = {imei: '1', client: 'deskdict', product: 'deskdict', mysticTime: 1700000000000, pointParam: 'mysticTime,client,product'};
  assert.equal(pointSigned(params, params.pointParam, 'k'), md5('client=deskdict&mysticTime=1700000000000&product=deskdict&key=k'));
  assert.equal(pointSigned({...params, client: ''}, params.pointParam, 'k'), md5('mysticTime=1700000000000&product=deskdict&key=k'));
});

test('parseEvents splits the SSE stream the translate endpoint returns', () => {
  const events = parseEvents([
    'event:begin',
    'data:{"type":0}',
    '',
    ': keep-alive comment',
    '',
    'event:message',
    'data:{"translation":"你"}',
    '',
    'event:message',
    'data:{"translation":"好"}',
    '',
    'event:error',
    'data:{"code":601,"msg":"无可用次数"}',
    '',
    'event:message',
    'data:not-json',
    '',
  ].join('\n'));
  assert.deepEqual(events.map(event => event.name), ['begin', 'message', 'message', 'error']);
  assert.equal(events.filter(event => event.name === 'message').map(event => event.data.translation).join(''), '你好');
  assert.equal(events.at(-1).data.code, 601);
});

test('language mapping falls back to English instead of sending an unknown code', () => {
  assert.equal(realtimeLanguage('auto'), 'zh-CHS');
  assert.equal(realtimeLanguage('zh-CN'), 'zh-CHS');
  assert.equal(realtimeLanguage('zh-TW'), 'zh-CHT');
  assert.equal(realtimeLanguage('en'), 'en');
  assert.equal(realtimeLanguage('ja'), 'ja');
  assert.equal(realtimeLanguage('klingon'), 'en');
  assert.equal(realtimeLanguage(undefined), 'en');
});

test('upstream messages are clamped and stripped before they reach the panel', () => {
  assert.equal(upstreamText('参数错误\u0000\n 失败'), '参数错误 失败');
  assert.equal(upstreamText(undefined), '');
  assert.equal(upstreamText('x'.repeat(200)).length, 80);
});

test('a stuck client window cannot hold the credential read past its budget', async () => {
  // Six windows that accept the DevTools handshake target but answer nothing: walking them one
  // 4 s timeout at a time (the previous implementation) would take 24 s and block the settings card.
  const silent = createTcpServer(socket => socket.on('error', () => {}));
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  const silentPort = silent.address().port;
  const targets = Array.from({length: 6}, (_, index) => ({
    type: 'page', url: `http://127.0.0.1/${index}`, webSocketDebuggerUrl: `ws://127.0.0.1:${silentPort}/devtools/page/${index}`,
  }));
  const listing = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify(targets));
  });
  await new Promise(resolve => listing.listen(0, '127.0.0.1', resolve));
  try {
    const started = Date.now();
    await assert.rejects(readClientCredentials({port: listing.address().port}), error => error.code === 'yd-client-signed-out');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 9000, `credential read took ${elapsed} ms, budget is 8 s`);
  } finally {
    await new Promise(resolve => listing.close(resolve));
    silent.closeAllConnections?.();
    await new Promise(resolve => silent.close(resolve));
  }
});
