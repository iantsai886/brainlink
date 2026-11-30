// Local Key Vault: OS-native encrypted secret storage with zero external dependencies.
//
// Threat model (honest scope):
// - Windows DPAPI (CurrentUser), macOS Keychain, and Linux libsecret protect stored secrets at
//   rest against other OS users and copied disk files.
// - They do NOT stop malicious processes running as the same OS user (including AI agents with
//   shell access).
// - "Zero raw-key exposure" applies specifically to BrainLink's own outputs (HTTP responses,
//   MCP tools, CLI output, config.json, Markdown vaults, and logs).
// - Secrets are passed to OS helpers exclusively over stdin — never via CLI argv or env vars.
// - Helper stderr is never interpolated into thrown errors (macOS `security -i` could echo stdin).
// - On Windows, the vault lives in Local AppData (%LOCALAPPDATA%\BrainLink when BRAINLINK_HOME is
//   unset, because DPAPI blobs are machine+user bound and must not roam) and fails closed with no
//   plaintext fallback.
// - Decrypted values are cached in memory per slot and automatically invalidated across processes
//   whenever keys/index.json mtime changes.

import { readFile, writeFile, mkdir, rename, unlink, stat } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { appHome } from './app-home.mjs';

export const KEY_VAULT_SERVICE = 'ai.brainlink.keys';
export const KEY_SLOTS = Object.freeze(['embed', 'reranker', 'backup']);
const KEY_SLOT_SET = new Set(KEY_SLOTS);

const memoryCache = new Map(); // cacheKey -> { value, indexMtimeMs }

export function clearKeyVaultCache() {
  memoryCache.clear();
}

// Single canonical home for all key slots (embed, reranker, backup).
// On Windows without BRAINLINK_HOME, use Local AppData (non-roaming) so DPAPI blobs never roam.
export function keyVaultHome(env = process.env, os = process.platform) {
  if (env?.BRAINLINK_HOME) return path.resolve(env.BRAINLINK_HOME);
  if (os === 'win32') {
    const localBase = env?.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
    return path.join(localBase, 'BrainLink');
  }
  return appHome(env);
}

export function validKeyName(name) {
  return typeof name === 'string' && KEY_SLOT_SET.has(name.trim().toLowerCase());
}

export function normalizeKeyName(name) {
  const clean = String(name || '').trim().toLowerCase();
  if (!KEY_SLOT_SET.has(clean)) {
    throw new Error(`Unsupported key slot "${clean}". Allowed slots: ${KEY_SLOTS.join(', ')}.`);
  }
  return clean;
}

function runWithStdin(spawnFn, cmd, args, stdinText = '', timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawnFn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, code: -1, stdout, stderr: 'Timed out' });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, spawnError: err?.code || 'SPAWN_ERROR', stdout, stderr: '' });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
    });
    try {
      if (stdinText) child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    } catch {}
  });
}

async function atomicWrite(file, content, mode = 0o600) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, { encoding: 'utf8', mode });
  await rename(tmp, file);
}

function dpapiFile(homeDir, name) {
  return path.join(homeDir, 'keys', `${name}.dpapi`);
}

function file0600Path(homeDir, name) {
  return path.join(homeDir, 'keys', `${name}.key`);
}

function indexPath(homeDir) {
  return path.join(homeDir, 'keys', 'index.json');
}

async function indexMtimeMs(homeDir) {
  try { return (await stat(indexPath(homeDir))).mtimeMs; }
  catch { return 0; }
}

const PS_PROTECT = [
  'Add-Type -AssemblyName System.Security',
  '$plain = [Console]::In.ReadToEnd()',
  '$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain)',
  '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join('; ');

const PS_UNPROTECT = [
  'Add-Type -AssemblyName System.Security',
  '$b64 = [Console]::In.ReadToEnd().Trim()',
  '$enc = [Convert]::FromBase64String($b64)',
  '$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))',
].join('; ');

export function createWindowsDpapiBackend(homeDir, spawnFn = spawn) {
  return {
    id: 'windows-dpapi',
    label: 'Windows DPAPI (CurrentUser)',
    encrypted: true,
    async get(name) {
      const f = dpapiFile(homeDir, name);
      if (!existsSync(f)) return '';
      const b64 = (await readFile(f, 'utf8')).trim();
      if (!b64) return '';
      const r = await runWithStdin(spawnFn, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_UNPROTECT], b64);
      if (!r.ok) throw new Error('Windows DPAPI decrypt failed.');
      return r.stdout;
    },
    async set(name, secret) {
      const r = await runWithStdin(spawnFn, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_PROTECT], secret);
      if (!r.ok || !r.stdout.trim()) {
        throw new Error('Windows DPAPI encrypt failed.');
      }
      await atomicWrite(dpapiFile(homeDir, name), r.stdout.trim() + '\n', 0o600);
    },
    async del(name) {
      try { await unlink(dpapiFile(homeDir, name)); } catch {}
    },
  };
}

function canonicalHomePath(p) {
  const abs = path.resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

export function keyVaultServiceName(homeDir, os = process.platform) {
  if (!homeDir) return KEY_VAULT_SERVICE;
  const defaultHome = canonicalHomePath(keyVaultHome({}, os));
  const resolved = canonicalHomePath(homeDir);
  if (resolved === defaultHome) return KEY_VAULT_SERVICE;
  const tag = createHash('sha256').update(resolved).digest('hex').slice(0, 12);
  return `${KEY_VAULT_SERVICE}-${tag}`;
}

export function createMacKeychainBackend(spawnFn = spawn, { service = KEY_VAULT_SERVICE } = {}) {
  return {
    id: 'macos-keychain',
    label: 'macOS Keychain',
    encrypted: true,
    service,
    async get(name) {
      const r = await runWithStdin(spawnFn, 'security', ['find-generic-password', '-s', service, '-a', name, '-w']);
      if (r.ok) return r.stdout.replace(/\r?\n$/, '');
      // Exit code 44 is errSecItemNotFound on macOS `security`. Any other failure (locked
      // keychain, timeout, spawn error) MUST throw rather than masquerading as "no key".
      if (r.code === 44) return '';
      throw new Error('macOS Keychain lookup failed.');
    },
    async set(name, secret) {
      if (/[\r\n\0]/.test(secret)) throw new Error('Key value cannot contain newlines or null bytes.');
      const escaped = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      // Pass secret via `security -i` stdin so it never appears in argv or process lists (`ps`).
      // Never include helper stderr in errors because `security -i` may echo the command line.
      const cmd = `add-generic-password -U -s "${service}" -a "${name}" -w "${escaped}"\n`;
      const r = await runWithStdin(spawnFn, 'security', ['-i'], cmd);
      if (!r.ok) throw new Error('macOS Keychain store failed.');
    },
    async del(name) {
      await runWithStdin(spawnFn, 'security', ['delete-generic-password', '-s', service, '-a', name]);
    },
  };
}

export function createLinuxLibsecretBackend(homeDir, { allowFileFallback = false, spawnFn = spawn, service = keyVaultServiceName(homeDir, 'linux') } = {}) {
  return {
    id: 'linux-libsecret',
    label: 'Linux Keyring (libsecret)',
    encrypted: true,
    service,
    async get(name) {
      const r = await runWithStdin(spawnFn, 'secret-tool', ['lookup', 'service', service, 'account', name]);
      if (r.ok) return r.stdout.replace(/\r?\n$/, '');
      // secret-tool exits 1 with empty stderr when no matching secret exists.
      const notFound = r.code === 1 && !r.stderr.trim();
      const missingBinary = r.spawnError === 'ENOENT';
      if (notFound || (missingBinary && allowFileFallback)) {
        if (allowFileFallback && existsSync(file0600Path(homeDir, name))) {
          return (await readFile(file0600Path(homeDir, name), 'utf8')).trim();
        }
        return '';
      }
      throw new Error('Linux keyring lookup failed.');
    },
    async set(name, secret) {
      const r = await runWithStdin(spawnFn, 'secret-tool', ['store', '--label', `BrainLink (${name})`, 'service', service, 'account', name], secret);
      if (r.ok) {
        try { await unlink(file0600Path(homeDir, name)); } catch {}
        return;
      }
      if (allowFileFallback) {
        await atomicWrite(file0600Path(homeDir, name), secret + '\n', 0o600);
        return { backend: 'file-0600', encrypted: false };
      }
      throw new Error('Linux keyring store failed.');
    },
    async del(name) {
      await runWithStdin(spawnFn, 'secret-tool', ['clear', 'service', service, 'account', name]);
      try { await unlink(file0600Path(homeDir, name)); } catch {}
    },
  };
}

// Always select the OS backend from the real host platform (process.platform) unless explicitly
// overridden via `backendOs`, so tests simulating `os: 'win32'` on Linux/macOS never try to spawn
// `powershell.exe`.
export function defaultKeyBackend(homeDir, { backendOs = process.platform, allowLinuxFileFallback = true, spawnFn = spawn } = {}) {
  if (backendOs === 'win32') return createWindowsDpapiBackend(homeDir, spawnFn);
  if (backendOs === 'darwin') return createMacKeychainBackend(spawnFn, { service: keyVaultServiceName(homeDir, 'darwin') });
  return createLinuxLibsecretBackend(homeDir, { allowFileFallback: allowLinuxFileFallback, spawnFn, service: keyVaultServiceName(homeDir, 'linux') });
}

export function createKeyVault(homeDir, opts = {}) {
  if (!homeDir) throw new Error('homeDir is required for KeyVault');
  const backend = opts.backend || defaultKeyBackend(homeDir, opts);
  const cacheKey = (name) => `${path.resolve(homeDir)}\0${backend.id}\0${name}`;

  async function readIndex() {
    try {
      const raw = await readFile(indexPath(homeDir), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.keys && typeof parsed.keys === 'object') {
        return parsed;
      }
    } catch {}
    return { schema: 1, keys: {} };
  }

  async function writeIndex(idx) {
    await atomicWrite(indexPath(homeDir), JSON.stringify(idx, null, 2) + '\n', 0o600);
  }

  return {
    homeDir: path.resolve(homeDir),
    backendId: backend.id,
    backendLabel: backend.label,
    encrypted: Boolean(backend.encrypted),

    async list() {
      const idx = await readIndex();
      return Object.values(idx.keys)
        .filter((k) => KEY_SLOT_SET.has(k?.name))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async get(rawName, { bypassCache = false } = {}) {
      const name = normalizeKeyName(rawName);
      const ck = cacheKey(name);
      const mtime = await indexMtimeMs(homeDir);
      if (!bypassCache && memoryCache.has(ck)) {
        const entry = memoryCache.get(ck);
        if (entry.indexMtimeMs === mtime) return entry.value;
      }
      const val = await backend.get(name);
      if (val) memoryCache.set(ck, { value: val, indexMtimeMs: mtime });
      else memoryCache.delete(ck);
      return val;
    },

    async set(rawName, rawValue, meta = {}) {
      const name = normalizeKeyName(rawName);
      const value = String(rawValue || '').trim();
      if (!value) throw new Error('Key value cannot be empty.');
      const res = await backend.set(name, value);
      const actualBackend = res?.backend || backend.id;
      const actualEncrypted = typeof res?.encrypted === 'boolean' ? res.encrypted : Boolean(backend.encrypted);
      const now = new Date().toISOString();
      const idx = await readIndex();
      const prev = idx.keys[name];
      const record = {
        name,
        label: String(meta.label || prev?.label || name).trim().slice(0, 80),
        backend: actualBackend,
        encrypted: actualEncrypted,
        last4: value.length >= 8 ? value.slice(-4) : '',
        provider_host: String(meta.provider_host ?? prev?.provider_host ?? '').trim().slice(0, 120),
        created_at: prev?.created_at || now,
        rotated_at: now,
        ...(meta.migrated_from_plain ? { migrated_from_plain_at: now } : {}),
      };
      idx.keys[name] = record;
      await writeIndex(idx);
      const mtime = await indexMtimeMs(homeDir);
      memoryCache.set(cacheKey(name), { value, indexMtimeMs: mtime });
      return record;
    },

    async remove(rawName) {
      const name = normalizeKeyName(rawName);
      memoryCache.delete(cacheKey(name));
      await backend.del(name);
      const idx = await readIndex();
      const existed = Boolean(idx.keys[name]);
      delete idx.keys[name];
      await writeIndex(idx);
      return { ok: true, deleted: name, existed };
    },

    async migrateLegacyPlainFile(legacyPath, slotName = 'embed', meta = {}) {
      const slot = normalizeKeyName(slotName);
      if (!legacyPath || !existsSync(legacyPath)) return { migrated: false };
      const plain = (await readFile(legacyPath, 'utf8')).trim();
      if (!plain) {
        try { await unlink(legacyPath); } catch {}
        return { migrated: false, removedEmpty: true };
      }
      const record = await this.set(slot, plain, { ...meta, migrated_from_plain: true });
      // Verify encrypted read-back from disk/OS store (bypassing memory cache) before deleting the plain file.
      const verify = await this.get(slot, { bypassCache: true });
      if (verify !== plain) {
        throw new Error('Encrypted key verification failed; legacy plain file preserved.');
      }
      await unlink(legacyPath);
      return { migrated: true, record };
    },
  };
}
