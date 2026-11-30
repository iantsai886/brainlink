// Local Setup-token-only routes for the AI Spend & Subscription Tracker.
// Data stays in appHome(env)/spend.json — never inside a vault, never exposed by MCP.
import {
  SUPPORTED_CURRENCIES,
  ZERO_DECIMAL_CURRENCIES,
  MAX_CSV_ROWS,
  loadSpend,
  summarizeSpend,
  addSubscription,
  updateSubscription,
  deleteSubscription,
  addUsageEntry,
  deleteUsageEntry,
  importUsageCsv,
} from '../../spend-tracker.mjs';

export function createSpendRoutes({ env, file, loadConfig, normalize }) {
  const readCfg = async () => {
    if (!loadConfig || !file) return { timezone: '', vaults: [] };
    try {
      const raw = await loadConfig(file);
      return normalize ? normalize(raw) : raw;
    } catch {
      return { timezone: '', vaults: [] };
    }
  };

  return {
    'GET /api/spend': async () => {
      const cfg = await readCfg();
      const data = await loadSpend(env);
      const summary = summarizeSpend(data, new Date(), { timeZone: cfg.timezone || '' });
      return {
        schema: data.schema,
        currencies: SUPPORTED_CURRENCIES,
        zero_decimal_currencies: ZERO_DECIMAL_CURRENCIES,
        max_csv_rows: MAX_CSV_ROWS,
        subscriptions: summary.subscriptions,
        usage_entries: [...data.usage_entries].sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
        summary: {
          month: summary.month,
          today: summary.today,
          timezone: summary.timezone,
          fx_conversion: false,
          active_subscriptions_count: summary.active_subscriptions_count,
          totals_by_currency: summary.totals_by_currency,
        },
      };
    },
    'POST /api/spend/subscriptions': async (body) => {
      const cfg = await readCfg();
      const entry = await addSubscription(body || {}, { env, timeZone: cfg.timezone || '', vaults: cfg.vaults || [] });
      return { ok: true, subscription: entry };
    },
    'POST /api/spend/subscriptions/update': async (body) => {
      const cfg = await readCfg();
      const entry = await updateSubscription(body?.id, body || {}, { env, timeZone: cfg.timezone || '', vaults: cfg.vaults || [] });
      return { ok: true, subscription: entry };
    },
    'POST /api/spend/subscriptions/delete': async (body) => {
      const cfg = await readCfg();
      return deleteSubscription(body?.id, { env, vaults: cfg.vaults || [] });
    },
    'POST /api/spend/usage': async (body) => {
      const cfg = await readCfg();
      const entry = await addUsageEntry(body || {}, { env, vaults: cfg.vaults || [] });
      return { ok: true, usage_entry: entry };
    },
    'POST /api/spend/usage/delete': async (body) => {
      const cfg = await readCfg();
      return deleteUsageEntry(body?.id, { env, vaults: cfg.vaults || [] });
    },
    'POST /api/spend/import-csv': async (body) => {
      const cfg = await readCfg();
      const result = await importUsageCsv(body?.csv, { env, vaults: cfg.vaults || [] });
      return { ok: true, imported: result.imported };
    },
  };
}
