import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createKeyVault, normalizeKeyName } from '../src/key-vault.mjs';
import { readEmbedApiKey, saveEmbedApiKey, embedKeyPath } from '../src/embed.mjs';
import { normalize, saveConfig } from '../src/config.mjs';
import { startSetup } from '../src/setup.mjs';
import { runDoctor } from '../src/doctor.mjs';

const tmp = (name) => mkdtemp(path.join(tmpdir(), `brainlink-keyvault-${name}-`));

function makeMockBackend() {
  const map = new Map();
  return {
    id: 'mock-os-keyring',
    label: 'Mock OS Keyring',
    encrypted: true,
    async get(name) { return map.get(name) || ''; },
    async set(name, val) { map.set(name, val); },
    async del(name) { map.delete(name); },
  };
}

test('KeyVault validates slot names, stores/rotates/deletes metadata without raw values, and scopes profiles', async () => {
  const home = await tmp('mock');
  const kv = createKeyVault(home, { backend: makeMockBackend() });

  assert.throws(() => normalizeKeyName('INVALID KEY!'), /Key name must be/);
  assert.throws(() => normalizeKeyName('../escape'), /Key name must be/);

  const secret1 = 'sk-proj-FIRSTSECRETVALUE1234567890';
  const rec1 = await kv.set('embed-api-key', secret1, {
    label: 'OpenAI Embeddings',
    provider_host: 'api.openai.com',
    allowed_profiles: ['work-profile'],
  });
  assert.equal(rec1.name, 'embed-api-key');
  assert.equal(rec1.encrypted, true);
  assert.equal(rec1.last4, '7890');
  assert.deepEqual(rec1.allowed_profiles, ['work-profile']);
  assert.equal(await kv.get('embed-api-key'), secret1);

  // Index file on disk must NEVER contain the raw secret
  const idxRaw = await readFile(path.join(home, 'keys', 'index.json'), 'utf8');
  assert.ok(!idxRaw.includes(secret1), 'keys/index.json must never contain raw secret');

  // Rotate key
  const secret2 = 'sk-proj-ROTATEDSECRETVALUE99998888';
  const rec2 = await kv.set('embed-api-key', secret2);
  assert.equal(rec2.last4, '8888');
  assert.deepEqual(rec2.allowed_profiles, ['work-profile']);
  assert.equal(await kv.get('embed-api-key'), secret2);

  // Delete key
  const del = await kv.remove('embed-api-key');
  assert.equal(del.ok, true);
  assert.equal(del.existed, true);
  assert.equal(await kv.get('embed-api-key'), '');
  assert.deepEqual(await kv.list(), []);
});

test('KeyVault migrates legacy plain embed-api-key and deletes plain file after verified read-back', async () => {
  const home = await tmp('migrate');
  const legacyFile = embedKeyPath(home);
  const legacySecret = 'sk-proj-LEGACYPLAINKEY1234567890ABCD';
  await writeFile(legacyFile, legacySecret + '\n', 'utf8');
  assert.equal(existsSync(legacyFile), true);

  const mock = makeMockBackend();
  const readBack = await readEmbedApiKey(home, { backend: mock });
  assert.equal(readBack, legacySecret);
  assert.equal(existsSync(legacyFile), false, 'Legacy plain embed-api-key must be deleted after verified migration');
  assert.equal(await mock.get('embed-api-key'), legacySecret);
});

test('Windows DPAPI backend encrypts secrets on disk so raw plaintext never appears in .dpapi blob', { skip: process.platform !== 'win32' }, async () => {
  const home = await tmp('win-dpapi');
  const secret = 'sk-proj-WINDOWSDPAPICANARY9876543210';
  const saved = await saveEmbedApiKey(home, secret);
  assert.equal(saved, true);

  const dpapiPath = path.join(home, 'keys', 'embed-api-key.dpapi');
  assert.equal(existsSync(dpapiPath), true, 'Expected encrypted .dpapi file to exist');
  assert.equal(existsSync(embedKeyPath(home)), false, 'Plain embed-api-key must not exist on disk');

  const blob = await readFile(dpapiPath, 'utf8');
  assert.ok(!blob.includes(secret), 'DPAPI encrypted blob must never contain plaintext secret');

  const decrypted = await readEmbedApiKey(home);
  assert.equal(decrypted, secret);
});

test('Setup /api/keys endpoints and brainlink doctor never expose raw secrets', async () => {
  const root = await tmp('setup-api');
  const home = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  const userHome = path.join(root, 'user');
  await mkdir(home, { recursive: true });
  await mkdir(vaultDir, { recursive: true });
  await mkdir(userHome, { recursive: true });
  await writeFile(path.join(vaultDir, 'Note.md'), '# Note\nHello.\n');

  const cfgFile = path.join(home, 'config.json');
  await saveConfig(normalize({ vaults: [{ name: 'Brain', path: vaultDir }] }), cfgFile);

  const mock = makeMockBackend();
  const secret = 'sk-proj-SETUPAPICANARYKEY555566667777';
  const setup = await startSetup({
    env: { BRAINLINK_HOME: home },
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
    keyVaultBackend: mock,
  });

  try {
    const postRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ name: 'embed-api-key', label: 'OpenAI Embeddings', value: secret }),
    });
    assert.equal(postRes.status, 200);
    const postText = await postRes.text();
    assert.ok(!postText.includes(secret), 'POST /api/keys must never echo raw key');
    const postJson = JSON.parse(postText);
    assert.equal(postJson.ok, true);
    assert.equal(postJson.key.last4, '7777');

    const getRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.ok(!getText.includes(secret), 'GET /api/keys must never expose raw key');
    const getJson = JSON.parse(getText);
    assert.equal(getJson.keys.length, 1);

    const stateRes = await fetch(`http://127.0.0.1:${setup.port}/api/state`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.ok(!(await stateRes.text()).includes(secret), 'GET /api/state must never expose raw key');

    const docOut = JSON.stringify(await runDoctor({ env: { BRAINLINK_HOME: home } }));
    assert.ok(!docOut.includes(secret), 'brainlink doctor must never expose raw key');

    const delRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ name: 'embed-api-key' }),
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted, 'embed-api-key');
  } finally {
    setup.server.close();
  }
});
