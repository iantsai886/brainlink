// Local Setup routes for the OS-encrypted Local Key Vault.
// Returns non-secret metadata ONLY — never echoes raw key values.
import { createKeyVault } from '../../key-vault.mjs';
import { appHome } from '../../app-home.mjs';

export function createKeyRoutes({ env, os = process.platform, keyVaultBackend = null }) {
  const vault = () => createKeyVault(appHome(env), { os, ...(keyVaultBackend ? { backend: keyVaultBackend } : {}) });

  return {
    'GET /api/keys': async () => {
      const kv = vault();
      const keys = await kv.list();
      return {
        backend: kv.backendId,
        backend_label: kv.backendLabel,
        encrypted: kv.encrypted,
        keys,
      };
    },
    'POST /api/keys': async (b) => {
      const kv = vault();
      const record = await kv.set(b?.name, b?.value, {
        label: b?.label,
        provider_host: b?.provider_host,
        allowed_profiles: Array.isArray(b?.allowed_profiles) ? b.allowed_profiles : [],
      });
      return {
        ok: true,
        backend: kv.backendId,
        backend_label: kv.backendLabel,
        encrypted: record.encrypted,
        key: record,
      };
    },
    'DELETE /api/keys': async (b) => {
      const kv = vault();
      return kv.remove(b?.name);
    },
  };
}
