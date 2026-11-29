// Local Setup routes for the OS-encrypted Local Key Vault (Phase 1 slots: embed, reranker, backup).
// Returns non-secret metadata ONLY — never echoes raw API keys.
import { existsSync } from 'node:fs';
import { createKeyVault, keyVaultHome, KEY_SLOTS } from '../../key-vault.mjs';
import { backupKeyFilePath, previewLegacyBackupKey, migrateBackupKeyToVault } from '../../backup-key.mjs';

export function createKeyRoutes({ env, os = process.platform, keyVaultBackend = null }) {
  const kvOpts = { os, ...(keyVaultBackend ? { backend: keyVaultBackend } : {}) };
  const vault = () => createKeyVault(keyVaultHome(env, os), kvOpts);

  return {
    'GET /api/keys': async () => {
      const kv = vault();
      const keys = await kv.list();
      const anyUnencrypted = keys.some((k) => k.encrypted !== true);
      const effectiveEncrypted = Boolean(kv.encrypted && !anyUnencrypted);
      return {
        backend: anyUnencrypted ? 'file-0600' : kv.backendId,
        backend_label: anyUnencrypted ? `${kv.backendLabel} (file-0600 fallback active)` : kv.backendLabel,
        encrypted: effectiveEncrypted,
        slots: KEY_SLOTS,
        legacy_backup_file: existsSync(backupKeyFilePath(env, os)),
        keys,
      };
    },
    'POST /api/keys': async (b) => {
      const name = String(b?.name || '').trim().toLowerCase();
      if (name === 'backup') {
        throw new Error('The backup key slot is managed by BrainLink Backup (or migrate backup-key.bin).');
      }
      const kv = vault();
      const record = await kv.set(name, b?.value, {
        label: b?.label,
        provider_host: b?.provider_host,
      });
      const keys = await kv.list();
      const anyUnencrypted = keys.some((k) => k.encrypted !== true);
      return {
        ok: true,
        backend: anyUnencrypted ? 'file-0600' : kv.backendId,
        backend_label: anyUnencrypted ? `${kv.backendLabel} (file-0600 fallback active)` : kv.backendLabel,
        encrypted: Boolean(record.encrypted && !anyUnencrypted),
        key: record,
      };
    },
    'POST /api/keys/migrate-backup': async (b) => {
      if (b?.confirm !== true || b?.saved_recovery_key !== true) {
        const preview = await previewLegacyBackupKey(env, kvOpts);
        return { ok: true, preview: true, ...preview };
      }
      const res = await migrateBackupKeyToVault(env, kvOpts);
      return { ok: true, ...res };
    },
    'DELETE /api/keys': async (b) => {
      const name = String(b?.name || '').trim().toLowerCase();
      if (name === 'backup') {
        throw new Error('Cannot delete the active backup recovery key from Local Keys.');
      }
      const kv = vault();
      return kv.remove(name);
    },
  };
}
