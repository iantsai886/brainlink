import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, symlink, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  KEY_SLOTS,
  KEY_VAULT_SERVICE,
  keyVaultHome,
  keyVaultServiceName,
  createKeyVault,
  clearKeyVaultCache,
  normalizeKeyName,
  createWindowsDpapiBackend,
  createMacKeychainBackend,
  createLinuxLibsecretBackend,
} from '../src/key-vault.mjs';
import { readEmbedApiKey, saveEmbedApiKey, embedKeyPath } from '../src/embed.mjs';
import { createOrReadBackupRecoveryKey, readBackupKey, parseBackupKey, migrateBackupKeyToVault, backupKeyFilePath } from '../src/backup-key.mjs';
import { normalize, saveConfig } from '../src/config.mjs';
import { startSetup } from '../src/setup.mjs';
import { runDoctor } from '../src/doctor.mjs';

const tmp = (name) => mkdtemp(path.join(tmpdir(), `brainlink-keyvault-${name}-`));

function makeMockBackend() {
  const map = new Map();
  let getCalls = 0;
  return {
    id: 'mock-os-keyring',
    label: 'Mock OS Keyring',
    encrypted: true,
    get calls() { return getCalls; },
    async get(name) { getCalls++; return map.get(name) || ''; },
    async set(name, val) { map.set(name, val); },
    async del(name) { map.delete(name); },
  };
}

function makeFakeSpawn() {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let stdinData = '';
    child.stdin = {
      write(chunk) { stdinData += String(chunk); },
      end() {
        calls.push({ cmd, args: [...args], opts, stdin: stdinData });
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('FAKE_ENCRYPTED_OUTPUT'));
          child.emit('close', 0);
        });
      },
    };
    child.kill = () => {};
    return child;
  };
  return { spawnFn, calls };
}

test('KeyVault restricts to fixed Phase 1 slots (embed, reranker, backup), caches decrypted values, and never stores raw keys in index.json', async () => {
  clearKeyVaultCache();
  const home = await tmp('slots-cache');
  const mock = makeMockBackend();
  const kv = createKeyVault(home, { backend: mock });

  assert.deepEqual(KEY_SLOTS, ['embed', 'reranker', 'backup']);
  assert.throws(() => normalizeKeyName('custom-slot'), /Allowed slots: embed, reranker, backup/);
  assert.throws(() => normalizeKeyName('../escape'), /Allowed slots/);

  const secret1 = 'sk-proj-FIRSTSECRETVALUE1234567890';
  const rec1 = await kv.set('embed', secret1, { label: 'OpenAI Embeddings', provider_host: 'api.openai.com' });
  assert.equal(rec1.name, 'embed');
  assert.equal(rec1.encrypted, true);
  assert.equal(rec1.last4, '7890');
  assert.equal('allowed_profiles' in rec1, false);

  // Cache hit after set() -> 0 backend get calls
  assert.equal(await kv.get('embed'), secret1);
  assert.equal(mock.calls, 0);

  // Bypassing cache reads from backend once, then subsequent get hits cache again
  assert.equal(await kv.get('embed', { bypassCache: true }), secret1);
  assert.equal(mock.calls, 1);
  assert.equal(await kv.get('embed'), secret1);
  assert.equal(mock.calls, 1);

  const idxRaw = await readFile(path.join(home, 'keys', 'index.json'), 'utf8');
  assert.ok(!idxRaw.includes(secret1), 'keys/index.json must never contain raw secret');

  // Rotate invalidates cache and updates value
  const secret2 = 'sk-proj-ROTATEDSECRETVALUE99998888';
  const rec2 = await kv.set('embed', secret2);
  assert.equal(rec2.last4, '8888');
  assert.equal(await kv.get('embed'), secret2);

  // Remove invalidates cache
  const del = await kv.remove('embed');
  assert.equal(del.ok, true);
  assert.equal(await kv.get('embed'), '');
});

test('OS backends pass secrets strictly via stdin and never via spawned argv or env', async () => {
  const home = await tmp('stdin-only');
  const canarySecret = 'sk-stdin-only-CANARYSECRET99887766';

  for (const [label, createBackend] of [
    ['windows-dpapi', (spawnFn) => createWindowsDpapiBackend(home, spawnFn)],
    ['macos-keychain', (spawnFn) => createMacKeychainBackend(spawnFn)],
    ['linux-libsecret', (spawnFn) => createLinuxLibsecretBackend(home, { spawnFn })],
  ]) {
    const { spawnFn, calls } = makeFakeSpawn();
    const backend = createBackend(spawnFn);
    await backend.set('embed', canarySecret);
    assert.ok(calls.length >= 1, `${label} should spawn helper`);
    for (const call of calls) {
      assert.ok(!String(call.cmd).includes(canarySecret), `${label} cmd must not contain secret`);
      assert.ok(!call.args.join(' ').includes(canarySecret), `${label} argv must NEVER contain secret`);
      assert.ok(!JSON.stringify(call.opts?.env || {}).includes(canarySecret), `${label} env must NEVER contain secret`);
      assert.ok(call.stdin.includes(canarySecret), `${label} must pass secret over stdin`);
    }
  }
});

test('KeyVault migrates legacy plain embed-api-key, deletes plain file, prompts rotation, and clears prompt after rotation', async () => {
  clearKeyVaultCache();
  const home = await tmp('migrate-embed');
  const legacyFile = embedKeyPath(home);
  const legacySecret = 'sk-proj-LEGACYPLAINKEY1234567890ABCD';
  await writeFile(legacyFile, legacySecret + '\n', 'utf8');

  const mock = makeMockBackend();
  const readBack = await readEmbedApiKey(home, { backend: mock });
  assert.equal(readBack, legacySecret);
  assert.equal(existsSync(legacyFile), false, 'Legacy plain embed-api-key must be deleted after verified migration');

  const kv = createKeyVault(home, { backend: mock });
  const listed = await kv.list();
  assert.ok(listed[0].migrated_from_plain_at, 'Migrated embed key must record migrated_from_plain_at for rotation prompt');

  // Rotating clears migrated_from_plain_at
  const rotated = 'sk-proj-NEWROTATEDKEY999988887777';
  await saveEmbedApiKey(home, rotated, { backend: mock });
  const afterRotate = await kv.list();
  assert.equal(afterRotate[0].migrated_from_plain_at, undefined);
});

test('backup-key.bin migrates into encrypted backup slot, deletes plain file, and preserves 43-char recovery-key restore path', async () => {
  clearKeyVaultCache();
  const home = await tmp('migrate-backup');
  const env = { BRAINLINK_HOME: home };
  const rawKey = randomBytes(32);
  const recoveryText = rawKey.toString('base64url');
  assert.equal(recoveryText.length, 43);
  await writeFile(backupKeyFilePath(env), rawKey, { mode: 0o600 });
  assert.equal(existsSync(backupKeyFilePath(env)), true);

  const mock = makeMockBackend();
  const mig = await migrateBackupKeyToVault(env, { backend: mock });
  assert.equal(mig.migrated, true);
  assert.equal(existsSync(backupKeyFilePath(env)), false, 'backup-key.bin must be deleted after verified migration');

  // readBackupKey reads from encrypted backup slot and matches 43-char recovery key byte-for-byte
  const keyBuf = await readBackupKey(env, { backend: mock });
  assert.deepEqual(keyBuf, parseBackupKey(recoveryText));
});

test('PR19 review fixes: unified Windows home (BRAINLINK_HOME unset), two-step backup migration confirm, honest unencrypted badge, cross-process cache invalidation, and no stderr leak', async () => {
  clearKeyVaultCache();
  // (1) Windows path unity when BRAINLINK_HOME is unset: Local AppData used for ALL slots
  const root = await tmp('pr19-fixes');
  const localAppData = path.join(root, 'Local');
  const roamingAppData = path.join(root, 'Roaming');
  const winEnv = { LOCALAPPDATA: localAppData, APPDATA: roamingAppData };
  const resolvedWinHome = keyVaultHome(winEnv, 'win32');
  assert.equal(resolvedWinHome, path.join(localAppData, 'BrainLink'));
  assert.equal(backupKeyFilePath(winEnv, 'win32'), path.join(localAppData, 'BrainLink', 'backup-key.bin'));

  // (4) Cross-process cache invalidation when keys/index.json mtime changes
  const cacheHome = path.join(root, 'cache-home');
  const mock = makeMockBackend();
  const kv = createKeyVault(cacheHome, { backend: mock });
  await kv.set('embed', 'sk-first-value-11112222');
  assert.equal(await kv.get('embed'), 'sk-first-value-11112222');
  assert.equal(mock.calls, 0);
  // Simulate another process updating the backend + bumping index.json mtime
  await mock.set('embed', 'sk-rotated-in-other-proc-9999');
  const idxFile = path.join(cacheHome, 'keys', 'index.json');
  const future = new Date(Date.now() + 5000);
  await utimes(idxFile, future, future);
  assert.equal(await kv.get('embed'), 'sk-rotated-in-other-proc-9999');
  assert.equal(mock.calls, 1);

  // (6) Helper stderr containing secret is NEVER included in thrown errors
  const secretLeak = 'sk-STDERR-CANARY-NEVER-LEAK-776655';
  const failingSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      write() {},
      end() {
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from(`security: failed on ${secretLeak}`));
          child.emit('close', 1);
        });
      },
    };
    child.kill = () => {};
    return child;
  };
  const macBackend = createMacKeychainBackend(failingSpawn);
  await assert.rejects(
    () => macBackend.set('embed', secretLeak),
    (err) => !String(err.message).includes(secretLeak),
  );

  // (2) Two-step backup-key.bin migration preview + explicit confirmation AND (3) honest Unencrypted badge on file-0600 fallback
  const setupHome = path.join(root, 'setup-home');
  const vaultDir = path.join(root, 'vault');
  const userHome = path.join(root, 'user');
  await mkdir(setupHome, { recursive: true });
  await mkdir(vaultDir, { recursive: true });
  await mkdir(userHome, { recursive: true });
  await writeFile(path.join(vaultDir, 'Note.md'), '# Note\nTest.\n');
  await saveConfig(normalize({ vaults: [{ name: 'Brain', path: vaultDir }] }), path.join(setupHome, 'config.json'));

  const legacyRaw = randomBytes(32);
  const legacyText = legacyRaw.toString('base64url');
  const legacyBin = path.join(setupHome, 'backup-key.bin');
  await writeFile(legacyBin, legacyRaw, { mode: 0o600 });

  // Backend that simulates file-0600 fallback on set()
  const fallbackMap = new Map();
  const fallbackBackend = {
    id: 'linux-libsecret',
    label: 'Linux Keyring (libsecret)',
    encrypted: true,
    async get(name) { return fallbackMap.get(name) || ''; },
    async set(name, val) { fallbackMap.set(name, val); return { backend: 'file-0600', encrypted: false }; },
    async del(name) { fallbackMap.delete(name); },
  };

  const setup = await startSetup({
    env: { BRAINLINK_HOME: setupHome },
    home: userHome,
    os: 'linux',
    port: 0,
    openUrl: null,
    useCli: false,
    keyVaultBackend: fallbackBackend,
  });
  try {
    // Preview returns 43-char recovery key + profile-reset warning and keeps backup-key.bin intact
    const prevRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys/migrate-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ confirm: false }),
    });
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json();
    assert.equal(prevBody.preview, true);
    assert.equal(prevBody.recovery_key, legacyText);
    assert.match(prevBody.warning, /profile reset|another PC/i);
    assert.equal(existsSync(legacyBin), true, 'Preview must NOT delete backup-key.bin');

    // Confirm migrates and deletes backup-key.bin
    const confRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys/migrate-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ confirm: true, saved_recovery_key: true }),
    });
    assert.equal(confRes.status, 200);
    assert.equal((await confRes.json()).migrated, true);
    assert.equal(existsSync(legacyBin), false, 'Confirmed migration must delete backup-key.bin');

    // (3) Honest badge: since fallbackBackend returned encrypted: false (file-0600), GET /api/keys MUST report encrypted: false
    const getRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    const getBody = await getRes.json();
    assert.equal(getBody.encrypted, false, 'Top-level encrypted status must be false when any key fell back to file-0600');
    assert.equal(getBody.backend, 'file-0600');
  } finally {
    setup.server.close();
  }
});

test('backup key create-once: concurrent createOrReadBackupRecoveryKey calls return the same key, and transient get() failure throws without overwriting', async () => {
  clearKeyVaultCache();
  const root = await tmp('backup-race');
  const home = path.join(root, 'home');
  const env = { BRAINLINK_HOME: home };

  // (a) Concurrent createOrReadBackupRecoveryKey calls must return identical key (one created, one reused)
  const store = new Map();
  let setCount = 0;
  const slowBackend = {
    id: 'mock-slow',
    label: 'Mock Slow Keyring',
    encrypted: true,
    async get(name) {
      await new Promise((r) => setTimeout(r, 20));
      return store.get(name) || '';
    },
    async set(name, val) {
      setCount++;
      await new Promise((r) => setTimeout(r, 40));
      store.set(name, val);
    },
    async del(name) { store.delete(name); },
  };

  const [r1, r2] = await Promise.all([
    createOrReadBackupRecoveryKey(env, { backend: slowBackend }),
    createOrReadBackupRecoveryKey(env, { backend: slowBackend }),
  ]);
  assert.equal(r1.key, r2.key, 'Concurrent backup key creation must return the exact same key');
  assert.equal([r1.created, r2.created].filter(Boolean).length, 1, 'Exactly one caller must report created: true');
  assert.equal(setCount, 1, 'Backend set() must be called only once');

  // (b) Transient get() failure on an existing key MUST throw and leave stored key untouched
  clearKeyVaultCache();
  const originalKey = r1.key;
  let failOnce = true;
  const flakyBackend = {
    id: 'mock-slow',
    label: 'Mock Flaky Keyring',
    encrypted: true,
    async get(name) {
      if (failOnce) {
        failOnce = false;
        throw new Error('Transient keychain lock');
      }
      return store.get(name) || '';
    },
    async set(name, val) { store.set(name, val); },
    async del(name) { store.delete(name); },
  };

  await assert.rejects(() => createOrReadBackupRecoveryKey(env, { backend: flakyBackend }), /Transient keychain lock/);
  assert.equal(store.get('backup'), originalKey, 'Stored backup key must remain untouched after transient get() error');

  // (c) macOS security exit 44 = not found (''), any other exit/error throws; Linux secret-tool exit 1 (empty stderr) = not found (''), D-Bus error throws
  const exitSpawn = (code, stderrText = '', spawnError = null) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      write() {},
      end() {
        queueMicrotask(() => {
          if (spawnError) {
            const e = new Error(spawnError);
            e.code = spawnError;
            child.emit('error', e);
            return;
          }
          if (stderrText) child.stderr.emit('data', Buffer.from(stderrText));
          child.emit('close', code);
        });
      },
    };
    child.kill = () => {};
    return child;
  };

  assert.equal(await createMacKeychainBackend(exitSpawn(44)).get('backup'), '');
  await assert.rejects(() => createMacKeychainBackend(exitSpawn(36, 'keychain locked')).get('backup'), /macOS Keychain lookup failed/);
  await assert.rejects(() => createMacKeychainBackend(exitSpawn(-1, '', 'ENOENT')).get('backup'), /macOS Keychain lookup failed/);

  assert.equal(await createLinuxLibsecretBackend(home, { spawnFn: exitSpawn(1, '') }).get('backup'), '');
  await assert.rejects(() => createLinuxLibsecretBackend(home, { spawnFn: exitSpawn(1, 'Cannot autolaunch D-Bus') }).get('backup'), /Linux keyring lookup failed/);
  await assert.rejects(() => createLinuxLibsecretBackend(home, { spawnFn: exitSpawn(2, '') }).get('backup'), /Linux keyring lookup failed/);
});

test('missing backup key in backend (while recorded in index.json) refuses to generate a new key, and stale backup.lock > 60s is cleared', async () => {
  clearKeyVaultCache();
  const root = await tmp('missing-and-stale');
  const home1 = path.join(root, 'home1');
  const env1 = { BRAINLINK_HOME: home1 };
  const store1 = new Map();
  let setCalls1 = 0;
  const mock1 = {
    id: 'mock-missing',
    label: 'Mock Missing',
    encrypted: true,
    async get(name) { return store1.get(name) || ''; },
    async set(name, val) { setCalls1++; store1.set(name, val); },
    async del(name) { store1.delete(name); },
  };
  await createOrReadBackupRecoveryKey(env1, { backend: mock1 });
  assert.equal(setCalls1, 1);

  // Simulate OS keychain/DPAPI missing the secret while keys/index.json still has the 'backup' record
  store1.delete('backup');
  clearKeyVaultCache();
  await assert.rejects(
    () => createOrReadBackupRecoveryKey(env1, { backend: mock1 }),
    /Backup key is missing — restore it with your 43-character recovery key\./,
  );
  assert.equal(setCalls1, 1, 'Must NOT silently generate a replacement backup key');

  // Stale backup.lock (> 60s old) is automatically removed and key creation succeeds
  const home2 = path.join(root, 'home2');
  const env2 = { BRAINLINK_HOME: home2 };
  const lockPath = path.join(home2, 'keys', 'backup.lock');
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, '99999\n', 'utf8');
  const staleTime = new Date(Date.now() - 120_000);
  await utimes(lockPath, staleTime, staleTime);

  const mock2 = makeMockBackend();
  const created = await createOrReadBackupRecoveryKey(env2, { backend: mock2 });
  assert.equal(created.created, true);
  assert.equal(created.key.length, 43);
  assert.equal(existsSync(lockPath), false, 'Lock file should be removed after completion');
});

test('Windows DPAPI encrypts on disk (no plaintext in .dpapi) and fails closed with no plaintext fallback', { skip: process.platform !== 'win32' }, async () => {
  clearKeyVaultCache();
  const home = await tmp('win-dpapi');
  const secret = 'sk-proj-WINDOWSDPAPICANARY9876543210';
  const saved = await saveEmbedApiKey(home, secret);
  assert.equal(saved, true);

  const dpapiPath = path.join(home, 'keys', 'embed.dpapi');
  assert.equal(existsSync(dpapiPath), true, 'Expected encrypted embed.dpapi file to exist');
  assert.equal(existsSync(embedKeyPath(home)), false, 'Plain embed-api-key must not exist on disk');

  const blob = await readFile(dpapiPath, 'utf8');
  assert.ok(!blob.includes(secret), 'DPAPI encrypted blob must never contain plaintext secret');

  clearKeyVaultCache();
  const decrypted = await readEmbedApiKey(home);
  assert.equal(decrypted, secret);

  // Corrupt DPAPI file + plant a plain file -> Windows must fail closed rather than falling back to plaintext
  clearKeyVaultCache();
  await writeFile(dpapiPath, 'NOT_VALID_DPAPI_BASE64!!!\n', 'utf8');
  await assert.rejects(() => readEmbedApiKey(home), /Windows DPAPI decrypt failed/);
});

test('Setup /api/keys endpoints and brainlink doctor never expose raw secrets and block manual backup overwrite', async () => {
  clearKeyVaultCache();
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
      body: JSON.stringify({ name: 'embed', label: 'OpenAI Embeddings', value: secret }),
    });
    assert.equal(postRes.status, 200);
    const postText = await postRes.text();
    assert.ok(!postText.includes(secret), 'POST /api/keys must never echo raw key');
    assert.equal(JSON.parse(postText).key.last4, '7777');

    // Custom slot and manual backup overwrite must be rejected
    const badCustom = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ name: 'custom-slot', value: secret }),
    });
    assert.equal(badCustom.status, 400);

    const badBackup = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ name: 'backup', value: secret }),
    });
    assert.equal(badBackup.status, 400);

    const getRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.ok(!getText.includes(secret), 'GET /api/keys must never expose raw key');

    const stateRes = await fetch(`http://127.0.0.1:${setup.port}/api/state`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.ok(!(await stateRes.text()).includes(secret), 'GET /api/state must never expose raw key');

    const docOut = JSON.stringify(await runDoctor({ env: { BRAINLINK_HOME: home } }));
    assert.ok(!docOut.includes(secret), 'brainlink doctor must never expose raw key');

    const delRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-BrainLink-Token': setup.token },
      body: JSON.stringify({ name: 'embed' }),
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).deleted, 'embed');
  } finally {
    setup.server.close();
  }
});

test('keyVaultServiceName uses KEY_VAULT_SERVICE for default home, isolates custom BRAINLINK_HOME directories, and canonicalizes symlinks', async () => {
  const defaultDarwinHome = keyVaultHome({}, 'darwin');
  assert.equal(keyVaultServiceName(defaultDarwinHome, 'darwin'), KEY_VAULT_SERVICE);

  // Non-existent paths fall back to path.resolve and stay distinct
  const customA = keyVaultServiceName('/tmp/brainlink-isolated-a', 'darwin');
  const customB = keyVaultServiceName('/tmp/brainlink-isolated-b', 'darwin');
  assert.notEqual(customA, KEY_VAULT_SERVICE);
  assert.notEqual(customB, KEY_VAULT_SERVICE);
  assert.notEqual(customA, customB);
  assert.match(customA, /^ai\.brainlink\.keys-[a-f0-9]{12}$/);

  // Real directory vs symlink to that directory MUST map to the exact same Keychain service
  const root = await tmp('kv-symlink');
  const realDir = path.join(root, 'real-home');
  const linkDir = path.join(root, 'link-home');
  await mkdir(realDir, { recursive: true });
  let linked = false;
  try {
    await symlink(realDir, linkDir, 'junction');
    linked = true;
  } catch {
    try {
      await symlink(realDir, linkDir, 'dir');
      linked = true;
    } catch {}
  }
  if (linked) {
    assert.equal(
      keyVaultServiceName(realDir, 'darwin'),
      keyVaultServiceName(linkDir, 'darwin'),
      'Symlinked BRAINLINK_HOME must resolve to the same Keychain service as its real path',
    );
  }
});
