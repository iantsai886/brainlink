// Local-only AI Spend & Subscription Tracker.
// Stored strictly in appHome(env)/spend.json (NEVER inside a Markdown vault, NEVER exposed by MCP).
// - Per-entry ISO 4217 currency (default USD); totals are grouped strictly per currency with NO FX conversion.
// - Subscriptions support billing_period: 'monthly' | 'annual' (annual requires billing_month 1..12 and
//   exposes both annual_amount and monthly_equivalent; legacy annual rows without billing_month never guess).
// - billing_day > days in month clamps to the last day of that month (e.g. 31 -> Feb 28/29, Apr 30).
// - Uses configured timezone (cfg.timezone) for "this month" and renewal "today".
// - All read-modify-write operations serialize through an in-process queue + exclusive lock file.
// - Refuses to write spend.json if its path resolves inside any configured vault.
// - CSV import validates every row strictly (rejecting negative/NaN amounts, invalid dates, unknown currencies)
//   and enforces a hard row cap before writing anything.

import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { appHome } from './app-home.mjs';
import { zonedNow } from './core.mjs';

export const SPEND_SCHEMA = 1;
export const DEFAULT_CURRENCY = 'USD';
export const MAX_CSV_ROWS = 500;
export const MAX_CSV_BYTES = 90 * 1024;
export const MAX_SUBSCRIPTIONS = 200;
export const MAX_USAGE_ENTRIES = 5000;
const LOCK_STALE_MS = 60_000;
const LOCK_TIMEOUT_MS = 10_000;

export const SUPPORTED_CURRENCIES = Object.freeze([
  'USD', 'EUR', 'GBP', 'TWD', 'JPY', 'CAD', 'AUD', 'SGD', 'HKD', 'CHF',
  'CNY', 'KRW', 'INR', 'BRL', 'MXN', 'NZD', 'SEK', 'NOK', 'DKK', 'PLN',
  'ZAR', 'MYR', 'THB', 'PHP', 'IDR', 'VND',
]);
export const ZERO_DECIMAL_CURRENCIES = Object.freeze(['JPY', 'KRW', 'VND']);
const CURRENCY_SET = new Set(SUPPORTED_CURRENCIES);
const ZERO_DECIMAL_SET = new Set(ZERO_DECIMAL_CURRENCIES);
const BILLING_PERIODS = new Set(['monthly', 'annual']);

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export function formatSpendAmount(amount, currency = DEFAULT_CURRENCY) {
  const ccy = String(currency || DEFAULT_CURRENCY).trim().toUpperCase();
  const digits = ZERO_DECIMAL_SET.has(ccy) ? 0 : 2;
  return `${ccy} ${Number(amount || 0).toFixed(digits)}`;
}

export function spendFilePath(env = process.env) {
  return path.join(appHome(env), 'spend.json');
}

// Per-file in-process FIFO mutex + cross-process exclusive lock file for spend.json RMW safety.
const inProcessQueues = new Map();

async function acquireFileLock(lockPath) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      return;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const st = await stat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for spend.json lock.');
      }
      await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 15)));
    }
  }
}

async function withSpendLock(env, fn) {
  const file = spendFilePath(env);
  const key = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  const lockPath = `${file}.lock`;
  const prev = inProcessQueues.get(key) || Promise.resolve();
  let releaseQueue;
  const next = new Promise((resolve) => { releaseQueue = resolve; });
  inProcessQueues.set(key, next);
  await prev;
  try {
    await acquireFileLock(lockPath);
    try {
      return await fn();
    } finally {
      await unlink(lockPath).catch(() => {});
    }
  } finally {
    releaseQueue();
    if (inProcessQueues.get(key) === next) inProcessQueues.delete(key);
  }
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function resolveExistingOrParent(targetPath) {
  const rp = await realpath(targetPath).catch(() => null);
  if (rp) return rp;
  const dirRp = await realpath(path.dirname(targetPath)).catch(() => path.resolve(path.dirname(targetPath)));
  return path.join(dirRp, path.basename(targetPath));
}

export async function assertNotInsideVault(filePath, vaults = []) {
  if (!Array.isArray(vaults) || vaults.length === 0) return;
  const fileResolved = normalizePathForCompare(await resolveExistingOrParent(filePath));
  for (const v of vaults) {
    const rawVaultPath = typeof v?.path === 'string' ? v.path.trim() : '';
    if (!rawVaultPath) continue;
    const vaultResolved = normalizePathForCompare(await realpath(rawVaultPath).catch(() => path.resolve(rawVaultPath)));
    const rel = path.relative(vaultResolved, fileResolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error(`Refusing to write spend.json inside configured vault "${v.name || rawVaultPath}".`);
    }
  }
}

export function localIsoDate(now = new Date(), timeZone = '') {
  const ref = now instanceof Date ? now : new Date(now);
  const tz = String(timeZone || '').trim();
  if (tz) {
    try {
      return zonedNow(tz, ref).slice(0, 10);
    } catch {}
  }
  return ref.toISOString().slice(0, 10);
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

export function nextRenewalDate(billingDay, billingPeriod = 'monthly', now = new Date(), { timeZone = '', billingMonth = null } = {}) {
  const todayIso = localIsoDate(now, timeZone);
  const todayYear = Number(todayIso.slice(0, 4));
  const todayMonth = Number(todayIso.slice(5, 7));

  if (billingPeriod === 'annual') {
    const m = Number(billingMonth);
    if (!Number.isInteger(m) || m < 1 || m > 12) return null;
    const thisYearCandidate = clampBillingDate(todayYear, m, billingDay);
    if (thisYearCandidate >= todayIso) return thisYearCandidate;
    return clampBillingDate(todayYear + 1, m, billingDay);
  }

  const thisMonthCandidate = clampBillingDate(todayYear, todayMonth, billingDay);
  if (thisMonthCandidate >= todayIso) return thisMonthCandidate;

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

export function validateAmount(raw, label = 'Amount', currency = DEFAULT_CURRENCY) {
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
  const rounded = round2(num);
  const ccy = String(currency || DEFAULT_CURRENCY).trim().toUpperCase();
  if (ZERO_DECIMAL_SET.has(ccy) && !Number.isInteger(num)) {
    throw new Error(`${ccy} ${label.toLowerCase()} must be a whole number (no decimals).`);
  }
  return rounded;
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

export function validateBillingMonth(raw, { required = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw new Error('billing_month (1-12) is required for annual subscriptions.');
    return null;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 12) {
    throw new Error('billing_month must be an integer from 1 to 12.');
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

export async function saveSpend(data, env = process.env, { vaults = [] } = {}) {
  const file = spendFilePath(env);
  await assertNotInsideVault(file, vaults);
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

export function decorateSubscription(sub, now = new Date(), { timeZone = '' } = {}) {
  const period = sub.billing_period === 'annual' ? 'annual' : 'monthly';
  const amount = round2(sub.amount);
  const monthlyEquivalent = period === 'annual' ? round2(amount / 12) : amount;
  const annualAmount = period === 'annual' ? amount : null;
  const rawMonth = Number(sub.billing_month);
  const billingMonth = period === 'annual' && Number.isInteger(rawMonth) && rawMonth >= 1 && rawMonth <= 12
    ? rawMonth
    : null;
  const needsBillingMonth = period === 'annual' && billingMonth === null;
  return {
    ...sub,
    billing_period: period,
    billing_month: billingMonth,
    needs_billing_month: needsBillingMonth,
    amount,
    currency: sub.currency || DEFAULT_CURRENCY,
    monthly_equivalent: monthlyEquivalent,
    annual_amount: annualAmount,
    next_renewal_date: sub.active === false
      ? null
      : nextRenewalDate(sub.billing_day || 1, period, now, { timeZone, billingMonth }),
  };
}

export function summarizeSpend(data, now = new Date(), { timeZone = '' } = {}) {
  const todayIso = localIsoDate(now, timeZone);
  const thisMonthPrefix = todayIso.slice(0, 7); // YYYY-MM in configured timezone

  const subs = (data.subscriptions || []).map((s) => decorateSubscription(s, now, { timeZone }));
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
    today: todayIso,
    timezone: String(timeZone || '').trim() || 'UTC',
    fx_conversion: false,
    active_subscriptions_count: subs.filter((s) => s.active !== false).length,
    totals_by_currency: totalsByCurrency,
    subscriptions: subs,
  };
}

export async function addSubscription(input, { env = process.env, now = new Date(), timeZone = '', vaults = [] } = {}) {
  const name = cleanText(input?.name, 100);
  if (!name) throw new Error('Subscription name is required.');
  const provider = cleanText(input?.provider || name, 80);
  const currency = validateCurrency(input?.currency);
  const amount = validateAmount(input?.amount, 'Amount', currency);
  const billing_period = validateBillingPeriod(input?.billing_period);
  const billing_day = validateBillingDay(input?.billing_day);
  const billing_month = billing_period === 'annual'
    ? validateBillingMonth(input?.billing_month, { required: true })
    : null;
  const active = input?.active !== false;
  const notes = cleanText(input?.notes, 300);

  return withSpendLock(env, async () => {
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
      ...(billing_month !== null ? { billing_month } : {}),
      billing_day,
      active,
      notes,
      created_at: ts,
      updated_at: ts,
    };
    data.subscriptions.push(entry);
    await saveSpend(data, env, { vaults });
    return decorateSubscription(entry, now, { timeZone });
  });
}

export async function updateSubscription(id, patch, { env = process.env, now = new Date(), timeZone = '', vaults = [] } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Subscription id is required.');

  return withSpendLock(env, async () => {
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
    if (patch?.currency !== undefined) next.currency = validateCurrency(patch.currency);
    if (patch?.amount !== undefined) next.amount = validateAmount(patch.amount, 'Amount', next.currency);
    else if (patch?.currency !== undefined && ZERO_DECIMAL_SET.has(next.currency) && !Number.isInteger(next.amount)) {
      throw new Error(`${next.currency} amount must be a whole number (no decimals).`);
    }
    if (patch?.billing_period !== undefined) next.billing_period = validateBillingPeriod(patch.billing_period);
    if (patch?.billing_day !== undefined) next.billing_day = validateBillingDay(patch.billing_day);
    if (patch?.billing_month !== undefined) {
      next.billing_month = validateBillingMonth(patch.billing_month, { required: next.billing_period === 'annual' });
    }
    if (next.billing_period === 'monthly') {
      delete next.billing_month;
    } else if (patch?.billing_period === 'annual' && cur.billing_period !== 'annual') {
      next.billing_month = validateBillingMonth(next.billing_month, { required: true });
    }
    if (patch?.active !== undefined) next.active = Boolean(patch.active);
    if (patch?.notes !== undefined) next.notes = cleanText(patch.notes, 300);
    next.updated_at = (now instanceof Date ? now : new Date(now)).toISOString();

    data.subscriptions[idx] = next;
    await saveSpend(data, env, { vaults });
    return decorateSubscription(next, now, { timeZone });
  });
}

export async function deleteSubscription(id, { env = process.env, vaults = [] } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Subscription id is required.');
  return withSpendLock(env, async () => {
    const data = await loadSpend(env);
    const before = data.subscriptions.length;
    data.subscriptions = data.subscriptions.filter((s) => s.id !== targetId);
    if (data.subscriptions.length === before) throw new Error('Subscription not found.');
    await saveSpend(data, env, { vaults });
    return { deleted: true, id: targetId };
  });
}

export async function addUsageEntry(input, { env = process.env, now = new Date(), vaults = [] } = {}) {
  const date = validateIsoDate(input?.date);
  const provider = cleanText(input?.provider, 80);
  if (!provider) throw new Error('Provider is required.');
  const model = cleanText(input?.model, 80);
  const currency = validateCurrency(input?.currency);
  const amount = validateAmount(input?.amount, 'Amount', currency);
  const tokens_in = validateOptionalInt(input?.tokens_in, 'tokens_in');
  const tokens_out = validateOptionalInt(input?.tokens_out, 'tokens_out');
  const notes = cleanText(input?.notes, 300);

  return withSpendLock(env, async () => {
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
    await saveSpend(data, env, { vaults });
    return entry;
  });
}

export async function deleteUsageEntry(id, { env = process.env, vaults = [] } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Usage entry id is required.');
  return withSpendLock(env, async () => {
    const data = await loadSpend(env);
    const before = data.usage_entries.length;
    data.usage_entries = data.usage_entries.filter((u) => u.id !== targetId);
    if (data.usage_entries.length === before) throw new Error('Usage entry not found.');
    await saveSpend(data, env, { vaults });
    return { deleted: true, id: targetId };
  });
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

export async function importUsageCsv(csvText, { env = process.env, now = new Date(), maxRows = MAX_CSV_ROWS, vaults = [] } = {}) {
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
      const currency = iCurrency >= 0 ? validateCurrency(r[iCurrency]) : DEFAULT_CURRENCY;
      const amount = validateAmount(r[iAmount], 'Amount', currency);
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

  return withSpendLock(env, async () => {
    const data = await loadSpend(env);
    if (data.usage_entries.length + parsedEntries.length > MAX_USAGE_ENTRIES) {
      throw new Error(`Import would exceed maximum of ${MAX_USAGE_ENTRIES} stored usage entries.`);
    }
    data.usage_entries.push(...parsedEntries);
    await saveSpend(data, env, { vaults });
    return { imported: parsedEntries.length, entries: parsedEntries };
  });
}
