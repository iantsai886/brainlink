// Local Setup routes for the OS-encrypted Local Key Vault (Phase 1 slots: embed, reranker, backup).
// Returns non-secret metadata ONLY — never echoes raw key values.
import { existsSync } from 'node:fs';
import { createKeyVault, KEY_SLOTS } from '../../key-vault.mjs';
import { backupKeyFilePath, migrateBackupKeyToVault } from '../../backup-key.mjs';
import { appHome } from '../../app-home.mjs';

export function createKeyRoutes({ env, os = process.platform, keyVaultBackend = null }) {
  const kvOpts = { os, ...(keyVaultBackend ? { backend: keyVaultBackend } : {}) };
  const vault = () => createKeyVault(appHome(env), kvOpts);

  return {
    'GET /api/keys': async () => {
      const kv = vault();
      const keys = await kv.list();
      return {
        backend: kv.backendId,
        backend_label: kv.backendLabel,
        encrypted: kv.encrypted,
        slots: KEY_SLOTS,
        legacy_backup_file: existsSync(backupKeyFilePath(env)),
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
      return {
        ok: true,
        backend: kv.backendId,
        backend_label: kv.backendLabel,
        encrypted: record.encrypted,
        key: record,
      };
    },
    'POST /api/keys/migrate-backup': async () => {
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
