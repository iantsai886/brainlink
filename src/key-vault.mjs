// Local Key Vault: OS-native encrypted secret storage with zero external dependencies.
// - Windows: DPAPI (ProtectedData.Protect / Unprotect with DataProtectionScope.CurrentUser)
//            with secrets passed exclusively over stdin (never CLI args).
// - macOS:   Keychain (`security` CLI under service `ai.brainlink.keys`).
// - Linux:   libsecret (`secret-tool` under service `ai.brainlink.keys`), with honest
//            status reporting if no keyring daemon is available.
// Raw secret values are NEVER written to config.json, Markdown vaults, logs, or HTTP responses.

import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const KEY_VAULT_SERVICE = 'ai.brainlink.keys';
const KEY_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

export function validKeyName(name) {
  return typeof name === 'string' && KEY_NAME_RE.test(name.trim());
}

export function normalizeKeyName(name) {
  const clean = String(name || '').trim().toLowerCase();
  if (!KEY_NAME_RE.test(clean)) {
    throw new Error('Key name must be 2–48 lowercase letters, digits, hyphens, or underscores.');
  }
  return clean;
}

function runWithStdin(cmd, args, stdinText = '', timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
      resolve({ ok: false, code: -1, stdout, stderr: err.message });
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

function createWindowsDpapiBackend(homeDir) {
  return {
    id: 'windows-dpapi',
    label: 'Windows DPAPI (CurrentUser)',
    encrypted: true,
    async get(name) {
      const f = dpapiFile(homeDir, name);
      if (!existsSync(f)) return '';
      const b64 = (await readFile(f, 'utf8')).trim();
      if (!b64) return '';
      const r = await runWithStdin('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_UNPROTECT], b64);
      if (!r.ok) throw new Error(`Windows DPAPI decrypt failed: ${r.stderr.trim() || 'unknown error'}`);
      return r.stdout;
    },
    async set(name, secret) {
      const r = await runWithStdin('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_PROTECT], secret);
      if (!r.ok || !r.stdout.trim()) {
        throw new Error(`Windows DPAPI encrypt failed: ${r.stderr.trim() || 'unknown error'}`);
      }
      await atomicWrite(dpapiFile(homeDir, name), r.stdout.trim() + '\n', 0o600);
    },
    async del(name) {
      try { await unlink(dpapiFile(homeDir, name)); } catch {}
    },
  };
}

function createMacKeychainBackend() {
  return {
    id: 'macos-keychain',
    label: 'macOS Keychain',
    encrypted: true,
    async get(name) {
      const r = await runWithStdin('security', ['find-generic-password', '-s', KEY_VAULT_SERVICE, '-a', name, '-w']);
      return r.ok ? r.stdout.replace(/\r?\n$/, '') : '';
    },
    async set(name, secret) {
      if (/[\r\n\0]/.test(secret)) throw new Error('Key value cannot contain newlines or null bytes.');
      const escaped = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const cmd = `add-generic-password -U -s "${KEY_VAULT_SERVICE}" -a "${name}" -w "${escaped}"\n`;
      const r = await runWithStdin('security', ['-i'], cmd);
      if (!r.ok) throw new Error(`macOS Keychain store failed: ${r.stderr.trim() || 'unknown error'}`);
    },
    async del(name) {
      await runWithStdin('security', ['delete-generic-password', '-s', KEY_VAULT_SERVICE, '-a', name]);
    },
  };
}

function createLinuxLibsecretBackend(homeDir, { allowFileFallback = false } = {}) {
  return {
    id: 'linux-libsecret',
    label: 'Linux Keyring (libsecret)',
    encrypted: true,
    async get(name) {
      const r = await runWithStdin('secret-tool', ['lookup', 'service', KEY_VAULT_SERVICE, 'account', name]);
      if (r.ok && r.stdout) return r.stdout.replace(/\r?\n$/, '');
      if (allowFileFallback && existsSync(file0600Path(homeDir, name))) {
        return (await readFile(file0600Path(homeDir, name), 'utf8')).trim();
      }
      return '';
    },
    async set(name, secret) {
      const r = await runWithStdin('secret-tool', ['store', '--label', `BrainLink (${name})`, 'service', KEY_VAULT_SERVICE, 'account', name], secret);
      if (r.ok) {
        try { await unlink(file0600Path(homeDir, name)); } catch {}
        return;
      }
      if (allowFileFallback) {
        await atomicWrite(file0600Path(homeDir, name), secret + '\n', 0o600);
        return { backend: 'file-0600', encrypted: false };
      }
      throw new Error(`Linux keyring unavailable: ${r.stderr.trim() || 'secret-tool failed'}`);
    },
    async del(name) {
      await runWithStdin('secret-tool', ['clear', 'service', KEY_VAULT_SERVICE, 'account', name]);
      try { await unlink(file0600Path(homeDir, name)); } catch {}
    },
  };
}

export function defaultKeyBackend(homeDir, { os = process.platform, allowLinuxFileFallback = true } = {}) {
  if (os === 'win32') return createWindowsDpapiBackend(homeDir);
  if (os === 'darwin') return createMacKeychainBackend();
  return createLinuxLibsecretBackend(homeDir, { allowFileFallback: allowLinuxFileFallback });
}

export function createKeyVault(homeDir, opts = {}) {
  if (!homeDir) throw new Error('homeDir is required for KeyVault');
  const backend = opts.backend || defaultKeyBackend(homeDir, opts);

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
    backendId: backend.id,
    backendLabel: backend.label,
    encrypted: Boolean(backend.encrypted),

    async list() {
      const idx = await readIndex();
      return Object.values(idx.keys).sort((a, b) => a.name.localeCompare(b.name));
    },

    async get(rawName) {
      const name = normalizeKeyName(rawName);
      return await backend.get(name);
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
      const allowedProfiles = Array.isArray(meta.allowed_profiles)
        ? [...new Set(meta.allowed_profiles.map((p) => String(p || '').trim()).filter(Boolean))]
        : (prev?.allowed_profiles || []);
      const record = {
        name,
        label: String(meta.label || prev?.label || name).trim().slice(0, 80),
        backend: actualBackend,
        encrypted: actualEncrypted,
        last4: value.length >= 8 ? value.slice(-4) : '',
        provider_host: String(meta.provider_host ?? prev?.provider_host ?? '').trim().slice(0, 120),
        allowed_profiles: allowedProfiles,
        created_at: prev?.created_at || now,
        rotated_at: now,
      };
      idx.keys[name] = record;
      await writeIndex(idx);
      return record;
    },

    async remove(rawName) {
      const name = normalizeKeyName(rawName);
      await backend.del(name);
      const idx = await readIndex();
      const existed = Boolean(idx.keys[name]);
      delete idx.keys[name];
      await writeIndex(idx);
      return { ok: true, deleted: name, existed };
    },

    async migrateLegacyPlainFile(legacyPath, slotName = 'embed-api-key', meta = {}) {
      if (!legacyPath || !existsSync(legacyPath)) return { migrated: false };
      const plain = (await readFile(legacyPath, 'utf8')).trim();
      if (!plain) {
        try { await unlink(legacyPath); } catch {}
        return { migrated: false, removedEmpty: true };
      }
      const record = await this.set(slotName, plain, meta);
      // Verify encrypted read-back matches before deleting the legacy plain file.
      const verify = await this.get(slotName);
      if (verify !== plain) {
        throw new Error('Encrypted key verification failed; legacy plain file preserved.');
      }
      await unlink(legacyPath);
      return { migrated: true, record };
    },
  };
}
