import test from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv, createHash, randomBytes} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createTcpServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {classicSignedParams, decodeClassicPayload, decryptCookieValue, md5, parseClassicTranslation, parseEvents, pointSigned, readClientCredentials, readCookieHeader, readSession, realtimeLanguage, scanLocalStorageJson, scanLocalStorageToken, signedParams, sqliteTableRows, upstreamText, writeSession} from '../youdao.mjs';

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

test('the on-disk fallback parses the client cookie store without a sqlite dependency', async () => {
  const key = Buffer.from([...Array(32).keys()]);
  const bytes = await readFile(new URL('./fixtures/cookies.sqlite', import.meta.url));
  const table = sqliteTableRows(bytes, 'cookies');
  assert.ok(table, 'the fixture must parse as a sqlite cookies table');
  assert.deepEqual(table.columns, ['creation_utc', 'host_key', 'top_frame_site_key', 'name', 'value', 'encrypted_value', 'is_persistent']);
  assert.equal(table.rows.length, 307);
  assert.equal(sqliteTableRows(bytes, 'missing'), null);

  const header = readCookieHeader(bytes, key);
  // The broad `.youdao.com` cookie wins over the host-specific duplicate, foreign domains are
  // dropped, and both the encrypted blob stored across an overflow chain and the plain-text
  // column come back in one piece.
  assert.equal(header.split('; ')[0], 'DICT_SESS=sess-value');
  assert.ok(header.includes('DICT_LOGIN=login-value'));
  assert.ok(header.includes('utid=utid-value'));
  assert.ok(header.includes('PLAINKEY=plain-value'));
  assert.ok(header.includes(`BIGKEY=${'x'.repeat(9000)}`));
  assert.ok(!header.includes('narrow-sess'));
  assert.ok(!header.includes('nope'));
});

test('decryptCookieValue only accepts intact v10/v11 blobs', () => {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const blob = Buffer.concat([
    Buffer.from('v10', 'latin1'), nonce,
    cipher.update('DICT_SESS=abc'), cipher.final(), cipher.getAuthTag(),
  ]);
  assert.equal(decryptCookieValue(key, blob), 'DICT_SESS=abc');
  assert.equal(decryptCookieValue(key, Buffer.concat([blob, Buffer.from('!')])), '');
  assert.equal(decryptCookieValue(key, Buffer.from('plain-cookie-store')), '');
  assert.equal(decryptCookieValue(key, Buffer.alloc(0)), '');
});

test('scanLocalStorageToken finds the token inside leveldb framing, newest file first', () => {
  const current = 'cc5690773cda4b2dae3b697dafb039e1';
  const stale = '0123456789abcdef0123456789abcdef';
  // The bytes between the key and the value are leveldb record framing and can themselves be
  // hex, so the scan must lock onto the 32-char run instead of the first hex byte it sees.
  const record = (token) => Buffer.concat([
    Buffer.from([0x21, 0x00]), Buffer.from('ydtoken'),
    Buffer.from([0x01, 0x0c, 0x0d, 0x31, 0xf0, 0x4f]), Buffer.from(token),
    Buffer.from([0x01, 0x32, 0xab, 0x4f]), Buffer.from('https://shared.youdao.com'),
  ]);
  const files = [{name: 'b.ldb', bytes: record(current)}, {name: 'a.log', bytes: record(stale)}];
  assert.equal(scanLocalStorageToken(files), current);
  assert.equal(scanLocalStorageToken([{name: 'a.log', bytes: record(stale)}]), stale);
  assert.equal(scanLocalStorageToken([{name: 'a.log', bytes: Buffer.from('no token here')}]), '');
});

test('scanLocalStorageJson returns the newest parsable value for a localStorage key', () => {
  const files = [
    {name: 'b.ldb', bytes: Buffer.concat([Buffer.from('\x00\x01desk-dict_vipInfo.\x01{"isSVip":true,"isVip":false,"expire":false}')])},
    {name: 'a.log', bytes: Buffer.concat([Buffer.from('\x00\x01desk-dict_vipInfo.\x01{"isSVip":false,"isVip":true}')])},
  ];
  assert.equal(JSON.parse(scanLocalStorageJson(files, 'desk-dict_vipInfo')).isSVip, true);
  const interleaved = Buffer.from('desk-dict_vipInfo\x00{"isVip":false,"isS\x19\x0f\x30}\x00\x01desk-dict_vipInfo.\x01{"isSVip":false,"isVip":false,"expire":false}');
  assert.equal(JSON.parse(scanLocalStorageJson([{name: 'c.ldb', bytes: interleaved}], 'desk-dict_vipInfo')).expire, false);
  assert.equal(scanLocalStorageJson([{name: 'c.ldb', bytes: Buffer.alloc(0)}], 'desk-dict_vipInfo'), '');
});

test('the classic engine signs the fixed client,mysticTime,product block', () => {
  const params = classicSignedParams('k', 1700000000000);
  assert.equal(params.sign, md5('client=fanyideskweb&mysticTime=1700000000000&product=webfanyi&key=k'));
  assert.equal(params.pointParam, 'client,mysticTime,product');
  assert.equal(params.client, 'fanyideskweb');
  assert.equal(params.product, 'webfanyi');
});

test('classic responses decrypt with md5-derived AES material and flatten to one translation', async () => {
  const aesKey = 'ydsecret://query/key/B*RGygVywfNBwpmBaZg*WT7SIOUP2T0C9WHMZN39j^DAdaZhAnxvGcCY6VYFwnHl';
  const aesIv = 'ydsecret://query/iv/C@lZe2YzHtZ2CYgaXKSVfsb7Y4QWHjITPPZ0nQp87fBeJ!Iv6v^6fvi2WN@bYpJ4';
  const payload = JSON.stringify({
    code: 0, type: 'en2zh-CHS',
    translateResult: [[{tgt: '会议', src: 'The meeting'}, {tgt: '五分钟后开始。', src: ' will start in five minutes.'}]],
  });
  const cipher = createCipheriv('aes-128-cbc', createHash('md5').update(aesKey).digest(), createHash('md5').update(aesIv).digest());
  const sealed = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]).toString('base64');
  assert.equal(decodeClassicPayload(sealed, aesKey, aesIv), payload);
  assert.equal(parseClassicTranslation(payload), '会议五分钟后开始。');
  assert.equal(decodeClassicPayload('not base64###', aesKey, aesIv), '');
  assert.equal(parseClassicTranslation('{"code":50}'), '');
  assert.equal(parseClassicTranslation(JSON.stringify({code: 0, translateResult: [[{tgt: '第一段'}], [{tgt: '第二段'}]]})), '第一段\n第二段');
});

test('the Youdao session is encrypted at rest and old plaintext sessions migrate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mt-youdao-session-'));
  const file = join(dir, 'youdao-session.json');
  const session = {cookie: 'DICT_SESS=secret-cookie', token: 'secret-token', phone: '13800000000', vip: 'VIP', source: 'client', savedAt: 1};
  try {
    await writeSession(session, file);
    const protectedRaw = await readFile(file, 'utf8');
    assert.match(protectedRaw, /^dpapi:v1:/);
    assert.equal(protectedRaw.includes('secret-cookie'), false);
    assert.equal(protectedRaw.includes('secret-token'), false);
    assert.deepEqual(await readSession(file), session);

    await writeFile(file, JSON.stringify(session), 'utf8');
    assert.deepEqual(await readSession(file), session);
    assert.match(await readFile(file, 'utf8'), /^dpapi:v1:/);

    await writeFile(file, 'dpapi:v1:not-valid-base64%%%', 'utf8');
    assert.equal(await readSession(file), null);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('a truncated SQLite header is rejected without throwing', () => {
  const truncated = Buffer.alloc(120);
  Buffer.from('SQLite format 3\0').copy(truncated);
  truncated.writeUInt16BE(4096, 16);
  assert.equal(sqliteTableRows(truncated, 'cookies'), null);
});
