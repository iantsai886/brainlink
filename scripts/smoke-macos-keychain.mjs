#!/usr/bin/env node
// Real macOS Keychain end-to-end smoke test (Gate 2 for v1.6).
// Designed to run on macos-latest with a temporary unlocked keychain (MACOS_TEST_KEYCHAIN / MACOS_TEST_KEYCHAIN_PASS)
// and an isolated BRAINLINK_HOME temp dir. Uses fictional test secrets/vaults only.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createKeyVault, createMacKeychainBackend, keyVaultHome, keyVaultServiceName } from '../src/key-vault.mjs';
import { backupKeyFilePath, createOrReadBackupRecoveryKey } from '../src/backup-key.mjs';
import { backupOnce, verifyBackup, restoreBackupToEmpty } from '../src/backup.mjs';
import { normalize, saveConfig } from '../src/config.mjs';
import { startSetup } from '../src/setup.mjs';

if (process.platform !== 'darwin') {
  console.error('scripts/smoke-macos-keychain.mjs must be run on macOS (darwin).');
  process.exit(2);
}

const kcPath = process.env.MACOS_TEST_KEYCHAIN || '';
const kcPass = process.env.MACOS_TEST_KEYCHAIN_PASS || '';
if (!kcPath || !kcPass) {
  console.error('MACOS_TEST_KEYCHAIN and MACOS_TEST_KEYCHAIN_PASS must be set.');
  process.exit(2);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'brainlink-macos-kc-smoke-'));
const home = process.env.BRAINLINK_HOME || path.join(root, 'brainlink-home');
const userHome = path.join(root, 'user-home');
const env = { ...process.env, BRAINLINK_HOME: home };

const SECRET_V1 = `sk-macos-smoke-v1-${randomBytes(12).toString('hex')}`;
const SECRET_V2 = `sk-macos-smoke-v2-${randomBytes(12).toString('hex')}`;

// Spawn wrapper that captures `ps -ax -o args=` while every `security` subprocess is live
// and verifies neither argv nor `ps` ever contains any secret value.
const psSnapshots = [];
const observedArgvs = [];
function psAuditingSpawn(command, args, options) {
  observedArgvs.push([command, ...(args || [])].join(' '));
  const child = spawn(command, args, options);
  if (command === 'security') {
    try {
      const psOut = execFileSync('ps', ['-ax', '-o', 'args='], { encoding: 'utf8', timeout: 3000 });
      psSnapshots.push(psOut);
    } catch {}
  }
  return child;
}

function assertNoSecretInProcessList(label) {
  for (const cmdline of observedArgvs) {
    assert.ok(!cmdline.includes(SECRET_V1), `${label}: argv leaked SECRET_V1`);
    assert.ok(!cmdline.includes(SECRET_V2), `${label}: argv leaked SECRET_V2`);
  }
  for (const snap of psSnapshots) {
    assert.ok(!snap.includes(SECRET_V1), `${label}: ps output leaked SECRET_V1`);
    assert.ok(!snap.includes(SECRET_V2), `${label}: ps output leaked SECRET_V2`);
  }
}

try {
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  await saveConfig(normalize({ vaults: [] }), path.join(home, 'config.json'));

  const vaultHome = keyVaultHome(env, 'darwin');
  const service = keyVaultServiceName(vaultHome, 'darwin');
  const auditedBackend = createMacKeychainBackend(psAuditingSpawn, { service });
  const kv = createKeyVault(vaultHome, { os: 'darwin', backend: auditedBackend });

  // Clean up any pre-existing test items in the temp keychain
  await kv.remove('embed').catch(() => {});
  await kv.remove('reranker').catch(() => {});
  await kv.remove('backup').catch(() => {});

  // 1. Missing item -> exit 44 -> returns ''
  const missing = await auditedBackend.get('reranker');
  assert.equal(missing, '', 'Missing Keychain item (exit 44) must return empty string');

  // 2. Save, rotate, and delete `embed` key through Setup HTTP + real macOS Keychain backend
  const setup = await startSetup({
    env,
    home: userHome,
    os: 'darwin',
    port: 0,
    openUrl: null,
    useCli: false,
    keyVaultBackend: auditedBackend,
  });

  try {
    const authHeaders = { 'X-BrainLink-Token': setup.token, 'Content-Type': 'application/json' };

    // Save v1
    const save1 = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'embed', value: SECRET_V1, label: 'Smoke v1' }),
    });
    assert.equal(save1.status, 200);
    const save1Json = await save1.json();
    assert.equal(save1Json.backend_label, 'macOS Keychain');
    assert.equal(save1Json.encrypted, true);
    assert.ok(!JSON.stringify(save1Json).includes(SECRET_V1), 'POST /api/keys response must never echo raw key');
    assert.equal(await kv.get('embed'), SECRET_V1);

    // Rotate to v2
    const save2 = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'embed', value: SECRET_V2, label: 'Smoke v2' }),
    });
    assert.equal(save2.status, 200);
    const save2Json = await save2.json();
    assert.equal(save2Json.backend_label, 'macOS Keychain');
    assert.equal(save2Json.encrypted, true);
    assert.equal(await kv.get('embed'), SECRET_V2);

    // Verify GET /api/keys status
    const listRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.backend_label, 'macOS Keychain');
    assert.equal(listJson.encrypted, true);
    assert.ok(!JSON.stringify(listJson).includes(SECRET_V2), 'GET /api/keys must never expose raw key');

    // 3. Locked keychain MUST THROW on get(), never return ''
    execFileSync('security', ['lock-keychain', kcPath], { stdio: 'ignore' });
    let lockedError = null;
    try {
      await auditedBackend.get('embed');
    } catch (err) {
      lockedError = err;
    } finally {
      execFileSync('security', ['unlock-keychain', '-p', kcPass, kcPath], { stdio: 'ignore' });
    }
    assert.ok(lockedError, 'get() on a locked macOS Keychain MUST throw');
    assert.equal(await auditedBackend.get('embed'), SECRET_V2, 'After unlock, get() must return the stored key');

    // Delete embed key
    const delRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ name: 'embed' }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(await auditedBackend.get('embed'), '', 'Deleted key must return empty string (exit 44)');

    assertNoSecretInProcessList('save/rotate/delete');
    assert.ok(psSnapshots.length > 0, 'Expected at least one ps snapshot during security calls');

    // 4. Plant 32-byte backup-key.bin -> preview -> confirm with saved_recovery_key -> encrypted backup + restore
    const legacyFile = backupKeyFilePath(env, 'darwin');
    await mkdir(path.dirname(legacyFile), { recursive: true });
    const rawKeyBytes = randomBytes(32);
    const expectedRecoveryKey = rawKeyBytes.toString('base64url');
    assert.equal(expectedRecoveryKey.length, 43);
    await writeFile(legacyFile, rawKeyBytes, { mode: 0o600 });

    // Preview step (must NOT delete backup-key.bin)
    const previewRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys/migrate-backup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ confirm: false }),
    });
    assert.equal(previewRes.status, 200);
    const previewJson = await previewRes.json();
    assert.equal(previewJson.preview, true);
    assert.equal(previewJson.recovery_key, expectedRecoveryKey);
    assert.equal(existsSync(legacyFile), true, 'Preview must not delete backup-key.bin');

    // Confirm step with saved_recovery_key: true
    const confirmRes = await fetch(`http://127.0.0.1:${setup.port}/api/keys/migrate-backup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, saved_recovery_key: true }),
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = await confirmRes.json();
    assert.equal(confirmJson.migrated, true);
    assert.equal(existsSync(legacyFile), false, 'Confirmed migration must delete backup-key.bin');

    // Verify backup key now reads from macOS Keychain
    const { key: vaultBackupKey } = await createOrReadBackupRecoveryKey(env, { os: 'darwin', backend: auditedBackend });
    assert.equal(vaultBackupKey, expectedRecoveryKey);

    // Run one encrypted backup and restore into a fresh folder using the 43-char recovery key
    const vaultDir = path.join(root, 'vault');
    const backupDest = path.join(root, 'backups');
    const restoreDir = path.join(root, 'restored');
    await Promise.all([mkdir(vaultDir), mkdir(backupDest), mkdir(restoreDir)]);
    const noteBody = '# macOS Keychain Backup Smoke\n\nFICTIONAL_MACOS_KC_CANARY_42\n';
    await writeFile(path.join(vaultDir, 'Note.md'), noteBody);

    const backup = await backupOnce([{ name: 'SmokeVault', path: vaultDir }], backupDest, new Date(), [], {
      encryptionKey: vaultBackupKey,
    });
    assert.equal(backup.encrypted, true);
    const verify = await verifyBackup(backup.folder, expectedRecoveryKey);
    assert.equal(verify.ok, true);

    const restored = await restoreBackupToEmpty(backup.folder, restoreDir, expectedRecoveryKey);
    assert.equal(restored.file_count, 1);
    const restoredText = await readFile(path.join(restoreDir, '1-SmokeVault', 'Note.md'), 'utf8');
    assert.equal(restoredText, noteBody);

    process.stdout.write(JSON.stringify({
      ok: true,
      platform: process.platform,
      backend_label: 'macOS Keychain',
      encrypted: true,
      ps_snapshots_checked: psSnapshots.length,
      missing_item_exit44_empty: true,
      locked_keychain_threw: true,
      backup_key_migrated: true,
      backup_restored_files: restored.file_count,
    }, null, 2) + '\n');
  } finally {
    setup.server.close();
  }
} finally {
  try {
    const cleanupService = keyVaultServiceName(keyVaultHome(env, 'darwin'), 'darwin');
    const cleanupBackend = createMacKeychainBackend(spawn, { service: cleanupService });
    await cleanupBackend.del('embed').catch(() => {});
    await cleanupBackend.del('reranker').catch(() => {});
    await cleanupBackend.del('backup').catch(() => {});
  } catch {}
  await rm(root, { recursive: true, force: true });
}
