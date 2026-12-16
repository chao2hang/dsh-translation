import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {backendOf,readApi,resetApi,saveApi} from '../api-settings.mjs';

const defaults = {translationApiBase: 'https://example.com/v1', translationModel: 'demo-model', translationApiKey: ''};

test('backend selection persists and only skips custom endpoint validation for youdao', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mt-api-'));
  const file = join(dir, 'translation-api.json');
  try {
    assert.equal(backendOf('youdao'), 'youdao');
    assert.equal(backendOf('YODAO', 'custom'), 'custom');
    assert.equal(backendOf(undefined, 'youdao'), 'youdao');

    const started = await readApi(defaults, file);
    assert.equal(started.backend, 'custom');
    assert.equal(started.base, defaults.translationApiBase);

    const custom = await saveApi(started, {base: 'https://api.example.com/v1', model: 'm1', key: 'sk-test'}, file);
    assert.deepEqual(
      {base: custom.base, model: custom.model, key: custom.key, backend: custom.backend},
      {base: 'https://api.example.com/v1', model: 'm1', key: 'sk-test', backend: 'custom'},
    );
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.key, 'sk-test');

    const switched = await saveApi(await readApi(defaults, file), {backend: 'youdao', base: 'not a url', model: '', key: ''}, file);
    assert.equal(switched.backend, 'youdao');
    assert.equal(switched.base, 'https://api.example.com/v1');
    assert.equal(switched.model, 'm1');
    assert.equal(switched.key, 'sk-test');

    const reloaded = await readApi(defaults, file);
    assert.equal(reloaded.backend, 'youdao');
    assert.equal(reloaded.key, 'sk-test');

    await assert.rejects(() => saveApi(reloaded, {backend: 'custom', base: 'ftp://nope', model: 'm2'}, file));
    await assert.rejects(() => saveApi(reloaded, {backend: 'custom', base: 'https://a.example/v1', model: ''}, file));

    await writeFile(file, '{ not json', 'utf8');
    await assert.rejects(() => readApi(defaults, file));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('a plaintext key is read back unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mt-api-migrate-'));
  const file = join(dir, 'translation-api.json');
  try {
    await writeFile(file, JSON.stringify({base: 'https://api.example.com/v1', model: 'm1', key: 'sk-legacy', backend: 'custom'}), 'utf8');
    const loaded = await readApi(defaults, file);
    assert.equal(loaded.key, 'sk-legacy');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.key, 'sk-legacy');
    assert.equal((await readApi(defaults, file)).key, 'sk-legacy');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('a legacy DPAPI-encrypted key is ignored instead of being sent as an API key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mt-api-legacy-'));
  const file = join(dir, 'translation-api.json');
  try {
    await writeFile(file, JSON.stringify({base: 'https://api.example.com/v1', model: 'm1', key: 'dpapi:v1:c2VjcmV0', backend: 'custom'}), 'utf8');
    const loaded = await readApi(defaults, file);
    assert.equal(loaded.key, '');
    assert.equal(loaded.base, 'https://api.example.com/v1');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('a damaged settings file can be reset back to the plugin defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mt-api-reset-'));
  const file = join(dir, 'translation-api.json');
  try {
    await writeFile(file, '{ "base": "https://old.example/v1", "model": "m1", "key": "sk-keep-me"', 'utf8');
    await assert.rejects(() => readApi(defaults, file));

    const restored = await resetApi({...defaults, translationBackend: 'youdao'}, file);
    assert.deepEqual(restored, {base: 'https://example.com/v1', model: 'demo-model', key: '', backend: 'youdao'});

    const backups = (await readdir(dir)).filter(name => name.includes('.bak'));
    assert.equal(backups.length, 1);
    // The damaged file is kept, so whatever key it held is not lost silently.
    assert.match(await readFile(join(dir, backups[0]), 'utf8'), /sk-keep-me/);

    const fresh = await readApi(defaults, file);
    assert.equal(fresh.base, 'https://example.com/v1');
    assert.equal((await resetApi(defaults, file)).backend, 'custom');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
