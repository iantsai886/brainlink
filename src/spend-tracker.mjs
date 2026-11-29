// Local-only AI Spend & Subscription Tracker.
// Stored strictly in appHome(env)/spend.json (NEVER inside a Markdown vault, NEVER exposed by MCP).
// - Per-entry ISO 4217 currency (default USD); totals are grouped strictly per currency with NO FX conversion.
// - Subscriptions support billing_period: 'monthly' | 'annual' (annual exposes both annual_amount and monthly_equivalent).
// - billing_day > days in month clamps to the last day of that month (e.g. 31 -> Feb 28/29, Apr 30).
// - CSV import validates every row strictly (rejecting negative/NaN amounts, invalid dates, unknown currencies)
//   and enforces a hard row cap before writing anything.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { appHome } from './app-home.mjs';

export const SPEND_SCHEMA = 1;
export const DEFAULT_CURRENCY = 'USD';
export const MAX_CSV_ROWS = 500;
export const MAX_CSV_BYTES = 90 * 1024;
export const MAX_SUBSCRIPTIONS = 200;
export const MAX_USAGE_ENTRIES = 5000;

export const SUPPORTED_CURRENCIES = Object.freeze([
  'USD', 'EUR', 'GBP', 'TWD', 'JPY', 'CAD', 'AUD', 'SGD', 'HKD', 'CHF',
  'CNY', 'KRW', 'INR', 'BRL', 'MXN', 'NZD', 'SEK', 'NOK', 'DKK', 'PLN',
  'ZAR', 'MYR', 'THB', 'PHP', 'IDR', 'VND',
]);
const CURRENCY_SET = new Set(SUPPORTED_CURRENCIES);
const BILLING_PERIODS = new Set(['monthly', 'annual']);

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export function spendFilePath(env = process.env) {
  return path.join(appHome(env), 'spend.json');
}

export function daysInMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function clampBillingDate(year, month1Based, billingDay) {
  const maxDay = daysInMonth(year, month1Based);
  const day = Math.min(Math.max(1, Math.trunc(billingDay)), maxDay);
  const mm = String(month1Based).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

export function nextRenewalDate(billingDay, billingPeriod = 'monthly', now = new Date()) {
  const ref = now instanceof Date ? now : new Date(now);
  const todayYear = ref.getUTCFullYear();
  const todayMonth = ref.getUTCMonth() + 1;
  const todayIso = ref.toISOString().slice(0, 10);

  const thisMonthCandidate = clampBillingDate(todayYear, todayMonth, billingDay);
  if (thisMonthCandidate >= todayIso) return thisMonthCandidate;

  if (billingPeriod === 'annual') {
    return clampBillingDate(todayYear + 1, todayMonth, billingDay);
  }
  const nextMonth = todayMonth === 12 ? 1 : todayMonth + 1;
  const nextYear = todayMonth === 12 ? todayYear + 1 : todayYear;
  return clampBillingDate(nextYear, nextMonth, billingDay);
}

export function validateCurrency(raw, { defaultToUsd = true } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (defaultToUsd) return DEFAULT_CURRENCY;
    throw new Error('Currency is required.');
  }
  const code = String(raw).trim().toUpperCase();
  if (!CURRENCY_SET.has(code)) {
    throw new Error(`Unsupported currency "${code}". Supported: ${SUPPORTED_CURRENCIES.join(', ')}.`);
  }
  return code;
}

export function validateAmount(raw, label = 'Amount') {
  if (raw === undefined || raw === null || raw === '') {
    throw new Error(`${label} is required.`);
  }
  const str = typeof raw === 'string' ? raw.trim() : raw;
  if (typeof str === 'string' && !/^-?\d+(?:\.\d+)?$/.test(str)) {
    throw new Error(`${label} must be a valid non-negative number.`);
  }
  const num = Number(str);
  if (!Number.isFinite(num) || Number.isNaN(num) || num < 0) {
    throw new Error(`${label} must be a non-negative finite number.`);
  }
  return round2(num);
}

export function validateBillingPeriod(raw, { defaultToMonthly = true } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (defaultToMonthly) return 'monthly';
    throw new Error('billing_period must be "monthly" or "annual".');
  }
  const period = String(raw).trim().toLowerCase();
  if (!BILLING_PERIODS.has(period)) {
    throw new Error(`Invalid billing_period "${raw}". Expected "monthly" or "annual".`);
  }
  return period;
}

export function validateBillingDay(raw) {
  if (raw === undefined || raw === null || raw === '') return 1;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 31) {
    throw new Error('billing_day must be an integer from 1 to 31.');
  }
  return num;
}

export function validateIsoDate(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`Invalid date "${raw}". Expected YYYY-MM-DD.`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`Invalid calendar date "${raw}".`);
  }
  return s;
}

function validateOptionalInt(raw, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return num;
}

function cleanText(raw, maxLen) {
  return String(raw ?? '').trim().slice(0, maxLen);
}

export function emptySpendState() {
  return { schema: SPEND_SCHEMA, subscriptions: [], usage_entries: [] };
}

export async function loadSpend(env = process.env) {
  const file = spendFilePath(env);
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      schema: SPEND_SCHEMA,
      subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [],
      usage_entries: Array.isArray(parsed?.usage_entries) ? parsed.usage_entries : [],
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return emptySpendState();
    throw new Error(`Could not read spend.json: ${err.message}`);
  }
}

export async function saveSpend(data, env = process.env) {
  const file = spendFilePath(env);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const payload = {
    schema: SPEND_SCHEMA,
    subscriptions: Array.isArray(data.subscriptions) ? data.subscriptions : [],
    usage_entries: Array.isArray(data.usage_entries) ? data.usage_entries : [],
  };
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
  return payload;
}

export function decorateSubscription(sub, now = new Date()) {
  const period = sub.billing_period === 'annual' ? 'annual' : 'monthly';
  const amount = round2(sub.amount);
  const monthlyEquivalent = period === 'annual' ? round2(amount / 12) : amount;
  const annualAmount = period === 'annual' ? amount : null;
  return {
    ...sub,
    billing_period: period,
    amount,
    currency: sub.currency || DEFAULT_CURRENCY,
    monthly_equivalent: monthlyEquivalent,
    annual_amount: annualAmount,
    next_renewal_date: sub.active === false ? null : nextRenewalDate(sub.billing_day || 1, period, now),
  };
}

export function summarizeSpend(data, now = new Date()) {
  const ref = now instanceof Date ? now : new Date(now);
  const thisMonthPrefix = ref.toISOString().slice(0, 7); // YYYY-MM

  const subs = (data.subscriptions || []).map((s) => decorateSubscription(s, ref));
  const usage = Array.isArray(data.usage_entries) ? data.usage_entries : [];

  const totalsByCurrency = {};
  const ensure = (ccy) => {
    if (!totalsByCurrency[ccy]) {
      totalsByCurrency[ccy] = {
        currency: ccy,
        monthly_subscriptions: 0,
        annual_subscriptions_total: 0,
        annual_subscriptions_monthly_equiv: 0,
        subscriptions_monthly_equiv: 0,
        usage_this_month: 0,
        usage_all_time: 0,
        combined_monthly_equiv: 0,
      };
    }
    return totalsByCurrency[ccy];
  };

  for (const s of subs) {
    if (s.active === false) continue;
    const bucket = ensure(s.currency);
    if (s.billing_period === 'annual') {
      bucket.annual_subscriptions_total = round2(bucket.annual_subscriptions_total + s.amount);
      bucket.annual_subscriptions_monthly_equiv = round2(bucket.annual_subscriptions_monthly_equiv + s.monthly_equivalent);
    } else {
      bucket.monthly_subscriptions = round2(bucket.monthly_subscriptions + s.amount);
    }
    bucket.subscriptions_monthly_equiv = round2(bucket.subscriptions_monthly_equiv + s.monthly_equivalent);
  }

  for (const u of usage) {
    const ccy = u.currency || DEFAULT_CURRENCY;
    const amt = round2(u.amount || 0);
    const bucket = ensure(ccy);
    bucket.usage_all_time = round2(bucket.usage_all_time + amt);
    if (String(u.date || '').startsWith(thisMonthPrefix)) {
      bucket.usage_this_month = round2(bucket.usage_this_month + amt);
    }
  }

  for (const bucket of Object.values(totalsByCurrency)) {
    bucket.combined_monthly_equiv = round2(bucket.subscriptions_monthly_equiv + bucket.usage_this_month);
  }

  return {
    month: thisMonthPrefix,
    fx_conversion: false,
    active_subscriptions_count: subs.filter((s) => s.active !== false).length,
    totals_by_currency: totalsByCurrency,
    subscriptions: subs,
  };
}

export async function addSubscription(input, { env = process.env, now = new Date() } = {}) {
  const name = cleanText(input?.name, 100);
  if (!name) throw new Error('Subscription name is required.');
  const provider = cleanText(input?.provider || name, 80);
  const amount = validateAmount(input?.amount, 'Amount');
  const currency = validateCurrency(input?.currency);
  const billing_period = validateBillingPeriod(input?.billing_period);
  const billing_day = validateBillingDay(input?.billing_day);
  const active = input?.active !== false;
  const notes = cleanText(input?.notes, 300);

  const data = await loadSpend(env);
  if (data.subscriptions.length >= MAX_SUBSCRIPTIONS) {
    throw new Error(`Maximum of ${MAX_SUBSCRIPTIONS} subscriptions reached.`);
  }
  const ts = (now instanceof Date ? now : new Date(now)).toISOString();
  const entry = {
    id: randomUUID(),
    name,
    provider,
    amount,
    currency,
    billing_period,
    billing_day,
    active,
    notes,
    created_at: ts,
    updated_at: ts,
  };
  data.subscriptions.push(entry);
  await saveSpend(data, env);
  return decorateSubscription(entry, now);
}

export async function updateSubscription(id, patch, { env = process.env, now = new Date() } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Subscription id is required.');
  const data = await loadSpend(env);
  const idx = data.subscriptions.findIndex((s) => s.id === targetId);
  if (idx === -1) throw new Error('Subscription not found.');

  const cur = data.subscriptions[idx];
  const next = { ...cur };
  if (patch?.name !== undefined) {
    const name = cleanText(patch.name, 100);
    if (!name) throw new Error('Subscription name cannot be empty.');
    next.name = name;
  }
  if (patch?.provider !== undefined) next.provider = cleanText(patch.provider, 80);
  if (patch?.amount !== undefined) next.amount = validateAmount(patch.amount, 'Amount');
  if (patch?.currency !== undefined) next.currency = validateCurrency(patch.currency);
  if (patch?.billing_period !== undefined) next.billing_period = validateBillingPeriod(patch.billing_period);
  if (patch?.billing_day !== undefined) next.billing_day = validateBillingDay(patch.billing_day);
  if (patch?.active !== undefined) next.active = Boolean(patch.active);
  if (patch?.notes !== undefined) next.notes = cleanText(patch.notes, 300);
  next.updated_at = (now instanceof Date ? now : new Date(now)).toISOString();

  data.subscriptions[idx] = next;
  await saveSpend(data, env);
  return decorateSubscription(next, now);
}

export async function deleteSubscription(id, { env = process.env } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Subscription id is required.');
  const data = await loadSpend(env);
  const before = data.subscriptions.length;
  data.subscriptions = data.subscriptions.filter((s) => s.id !== targetId);
  if (data.subscriptions.length === before) throw new Error('Subscription not found.');
  await saveSpend(data, env);
  return { deleted: true, id: targetId };
}

export async function addUsageEntry(input, { env = process.env, now = new Date() } = {}) {
  const date = validateIsoDate(input?.date);
  const provider = cleanText(input?.provider, 80);
  if (!provider) throw new Error('Provider is required.');
  const model = cleanText(input?.model, 80);
  const amount = validateAmount(input?.amount, 'Amount');
  const currency = validateCurrency(input?.currency);
  const tokens_in = validateOptionalInt(input?.tokens_in, 'tokens_in');
  const tokens_out = validateOptionalInt(input?.tokens_out, 'tokens_out');
  const notes = cleanText(input?.notes, 300);

  const data = await loadSpend(env);
  if (data.usage_entries.length >= MAX_USAGE_ENTRIES) {
    throw new Error(`Maximum of ${MAX_USAGE_ENTRIES} usage entries reached.`);
  }
  const entry = {
    id: randomUUID(),
    date,
    provider,
    model,
    amount,
    currency,
    ...(tokens_in !== null ? { tokens_in } : {}),
    ...(tokens_out !== null ? { tokens_out } : {}),
    notes,
    created_at: (now instanceof Date ? now : new Date(now)).toISOString(),
  };
  data.usage_entries.push(entry);
  await saveSpend(data, env);
  return entry;
}

export async function deleteUsageEntry(id, { env = process.env } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Usage entry id is required.');
  const data = await loadSpend(env);
  const before = data.usage_entries.length;
  data.usage_entries = data.usage_entries.filter((u) => u.id !== targetId);
  if (data.usage_entries.length === before) throw new Error('Usage entry not found.');
  await saveSpend(data, env);
  return { deleted: true, id: targetId };
}

// Strict RFC-4180 CSV parser (handles quoted fields, escaped "", CRLF/LF).
export function parseCsvRows(csvText) {
  if (typeof csvText !== 'string') throw new Error('CSV input must be a string.');
  if (Buffer.byteLength(csvText, 'utf8') > MAX_CSV_BYTES) {
    throw new Error(`CSV input exceeds maximum size of ${MAX_CSV_BYTES} bytes.`);
  }
  const text = csvText.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field.length > 0) throw new Error('Malformed CSV: unexpected quote inside unquoted field.');
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error('Malformed CSV: unterminated quoted field.');
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

export async function importUsageCsv(csvText, { env = process.env, now = new Date(), maxRows = MAX_CSV_ROWS } = {}) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) {
    throw new Error('CSV must include a header row and at least one data row.');
  }
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const dataRows = rows.slice(1);
  if (dataRows.length > maxRows) {
    throw new Error(`CSV exceeds the row cap of ${maxRows} rows (got ${dataRows.length}).`);
  }

  const col = (name) => header.indexOf(name);
  const iDate = col('date');
  const iProvider = col('provider');
  const iAmount = col('amount');
  if (iDate === -1 || iProvider === -1 || iAmount === -1) {
    throw new Error('CSV header must include required columns: date, provider, amount.');
  }
  const iCurrency = col('currency');
  const iModel = col('model');
  const iTokensIn = col('tokens_in');
  const iTokensOut = col('tokens_out');
  const iNotes = col('notes');

  const ts = (now instanceof Date ? now : new Date(now)).toISOString();
  const parsedEntries = [];

  for (let idx = 0; idx < dataRows.length; idx++) {
    const r = dataRows[idx];
    const rowNum = idx + 2; // 1-based line number including header
    try {
      const date = validateIsoDate(r[iDate]);
      const provider = cleanText(r[iProvider], 80);
      if (!provider) throw new Error('Provider is required.');
      const amount = validateAmount(r[iAmount], 'Amount');
      const currency = iCurrency >= 0 ? validateCurrency(r[iCurrency]) : DEFAULT_CURRENCY;
      const model = iModel >= 0 ? cleanText(r[iModel], 80) : '';
      const tokens_in = iTokensIn >= 0 ? validateOptionalInt(r[iTokensIn], 'tokens_in') : null;
      const tokens_out = iTokensOut >= 0 ? validateOptionalInt(r[iTokensOut], 'tokens_out') : null;
      const notes = iNotes >= 0 ? cleanText(r[iNotes], 300) : '';
      parsedEntries.push({
        id: randomUUID(),
        date,
        provider,
        model,
        amount,
        currency,
        ...(tokens_in !== null ? { tokens_in } : {}),
        ...(tokens_out !== null ? { tokens_out } : {}),
        notes,
        created_at: ts,
      });
    } catch (err) {
      throw new Error(`CSV row ${rowNum}: ${err.message}`);
    }
  }

  const data = await loadSpend(env);
  if (data.usage_entries.length + parsedEntries.length > MAX_USAGE_ENTRIES) {
    throw new Error(`Import would exceed maximum of ${MAX_USAGE_ENTRIES} stored usage entries.`);
  }
  data.usage_entries.push(...parsedEntries);
  await saveSpend(data, env);
  return { imported: parsedEntries.length, entries: parsedEntries };
}
