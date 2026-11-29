// Local Setup-token-only routes for the AI Spend & Subscription Tracker.
// Data stays in appHome(env)/spend.json — never inside a vault, never exposed by MCP.
import {
  SUPPORTED_CURRENCIES,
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

export function createSpendRoutes({ env }) {
  return {
    'GET /api/spend': async () => {
      const data = await loadSpend(env);
      const summary = summarizeSpend(data);
      return {
        schema: data.schema,
        currencies: SUPPORTED_CURRENCIES,
        max_csv_rows: MAX_CSV_ROWS,
        subscriptions: summary.subscriptions,
        usage_entries: [...data.usage_entries].sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
        summary: {
          month: summary.month,
          fx_conversion: false,
          active_subscriptions_count: summary.active_subscriptions_count,
          totals_by_currency: summary.totals_by_currency,
        },
      };
    },
    'POST /api/spend/subscriptions': async (body) => {
      const entry = await addSubscription(body || {}, { env });
      return { ok: true, subscription: entry };
    },
    'POST /api/spend/subscriptions/update': async (body) => {
      const entry = await updateSubscription(body?.id, body || {}, { env });
      return { ok: true, subscription: entry };
    },
    'POST /api/spend/subscriptions/delete': async (body) => {
      return deleteSubscription(body?.id, { env });
    },
    'POST /api/spend/usage': async (body) => {
      const entry = await addUsageEntry(body || {}, { env });
      return { ok: true, usage_entry: entry };
    },
    'POST /api/spend/usage/delete': async (body) => {
      return deleteUsageEntry(body?.id, { env });
    },
    'POST /api/spend/import-csv': async (body) => {
      const result = await importUsageCsv(body?.csv, { env });
      return { ok: true, imported: result.imported };
    },
  };
}
