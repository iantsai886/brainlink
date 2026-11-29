import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createKeyVault, keyVaultHome } from './key-vault.mjs';

const KEY_BYTES = 32;
const WINDOWS_SHARED_SIDS = ['*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545']; // Everyone, Authenticated Users, BUILTIN\Users
const keyHome = (env = process.env, os = process.platform) => keyVaultHome(env, os);
export const backupKeyFilePath = (env = process.env, os = process.platform) => path.join(keyHome(env, os), 'backup-key.bin');
const keyFile = backupKeyFilePath;

function secureWindowsKeyFile(file, env) {
  if (process.platform !== 'win32') return;
  try {
    const systemRoot = env.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
    const system32 = path.join(systemRoot, 'System32');
    const sidText = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
    const userSid = sidText.match(/\bS-1-(?:\d+-)+\d+\b/)?.[0];
    if (!userSid) throw new Error('Could not determine the current Windows user.');
    const icacls = path.join(system32, 'icacls.exe');
    execFileSync(icacls, [file, '/inheritance:r'], { stdio: 'ignore', windowsHide: true });
    execFileSync(icacls, [file, '/remove:g', ...WINDOWS_SHARED_SIDS], { stdio: 'ignore', windowsHide: true });
    execFileSync(icacls, [file, '/grant:r', `*${userSid}:(F)`, '*S-1-5-18:(F)', '*S-1-5-32-544:(F)'], { stdio: 'ignore', windowsHide: true });
  } catch {
    throw new Error('BrainLink could not restrict access to the Windows backup recovery key. Check this file’s permissions before using encrypted backups.');
  }
}

export function parseBackupKey(value) {
  if (Buffer.isBuffer(value)) {
    if (value.length !== KEY_BYTES) throw new Error('The backup recovery key is invalid.');
    return Buffer.from(value);
  }
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Enter the 43-character BrainLink backup recovery key.');
  const key = Buffer.from(value, 'base64url');
  if (key.length !== KEY_BYTES || key.toString('base64url') !== value) throw new Error('The backup recovery key is invalid.');
  return key;
}

export async function readBackupKey(env = process.env, opts = {}) {
  const os = opts.os || process.platform;
  const file = keyFile(env, os);
  // Check OS-encrypted Key Vault first. Never swallow a backend read failure — only fall
  // through to legacy backup-key.bin when the vault genuinely reports "not found" ('').
  const kv = createKeyVault(keyHome(env, os), opts);
  const fromVault = await kv.get('backup', { bypassCache: Boolean(opts.bypassCache) });
  if (fromVault) return parseBackupKey(fromVault);
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The local backup key file is not a regular file.');
    secureWindowsKeyFile(file, env);
    if (os !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('The local backup key file is accessible to other users; restrict its permissions before backing up.');
    return parseBackupKey(await readFile(file));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const STALE_LOCK_MS = 60_000;

async function withBackupKeyLock(vaultDir, fn) {
  const lockDir = path.join(vaultDir, 'keys');
  await mkdir(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, 'backup.lock');
  let acquired = false;
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      acquired = true;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {}
      await delay(25);
    }
  }
  if (!acquired) throw new Error('Timed out waiting for backup key lock.');
  try { return await fn(); }
  finally { await unlink(lockPath).catch(() => {}); }
}

export async function previewLegacyBackupKey(env = process.env, opts = {}) {
  const os = opts.os || process.platform;
  const file = keyFile(env, os);
  if (!existsSync(file)) return { exists: false };
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The local backup key file is not a regular file.');
  const rawBuf = parseBackupKey(await readFile(file));
  return {
    exists: true,
    recovery_key: rawBuf.toString('base64url'),
    warning: 'Save this 43-character recovery key somewhere safe before migrating. The OS-encrypted copy cannot be decrypted after a Windows profile reset or on another PC.',
  };
}

export async function migrateBackupKeyToVault(env = process.env, opts = {}) {
  const os = opts.os || process.platform;
  const file = keyFile(env, os);
  if (!existsSync(file)) return { migrated: false };
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The local backup key file is not a regular file.');
  const rawBuf = parseBackupKey(await readFile(file));
  const recoveryText = rawBuf.toString('base64url');
  const kv = createKeyVault(keyHome(env, os), opts);
  const record = await kv.set('backup', recoveryText, { label: 'Backup Recovery Key', migrated_from_plain: true });
  const verify = await kv.get('backup', { bypassCache: true });
  if (verify !== recoveryText || !parseBackupKey(verify).equals(rawBuf)) {
    throw new Error('Encrypted backup key verification failed; backup-key.bin preserved.');
  }
  await unlink(file);
  return { migrated: true, record };
}

export async function createOrReadBackupRecoveryKey(env = process.env, opts = {}) {
  const os = opts.os || process.platform;
  const existing = await readBackupKey(env, opts);
  if (existing) return { key: existing.toString('base64url'), created: false };
  const vaultDir = keyHome(env, os);
  return withBackupKeyLock(vaultDir, async () => {
    // Re-read inside the exclusive lock (bypassing cache) so concurrent callers never overwrite
    // a newly created backup key and always return the winner.
    const winner = await readBackupKey(env, { ...opts, bypassCache: true });
    if (winner) return { key: winner.toString('base64url'), created: false };
    const kv = createKeyVault(vaultDir, opts);
    // If index.json already records a backup key but the OS backend returned not-found, refuse
    // to silently generate a new key (which would orphan existing encrypted backups).
    if ((await kv.list()).some((k) => k.name === 'backup')) {
      throw new Error('Backup key is missing — restore it with your 43-character recovery key.');
    }
    const key = randomBytes(KEY_BYTES);
    const recoveryText = key.toString('base64url');
    await kv.set('backup', recoveryText, { label: 'Backup Recovery Key' });
    return { key: recoveryText, created: true };
  });
}

export async function requireBackupKey(env = process.env) {
  const key = await readBackupKey(env);
  if (!key) throw new Error('Encrypted backup is enabled but this device has no local backup key. Create or restore the key first.');
  return key;
}
