import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAX_CSV_ROWS,
  clampBillingDate,
  nextRenewalDate,
  formatSpendAmount,
  addSubscription,
  updateSubscription,
  deleteSubscription,
  addUsageEntry,
  importUsageCsv,
  loadSpend,
  summarizeSpend,
  spendFilePath,
} from '../src/spend-tracker.mjs';
import { normalize, saveConfig } from '../src/config.mjs';
import { createContext } from '../src/core.mjs';
import { createMcp } from '../src/server.mjs';
import { startSetup } from '../src/setup.mjs';

const tmp = (name) => mkdtemp(path.join(tmpdir(), `brainlink-spend-${name}-`));

test('billing_day > days in month clamps to the last day of that month (non-leap Feb, leap Feb, 30-day month)', () => {
  // Non-leap year February: 31 -> 2026-02-28
  assert.equal(clampBillingDate(2026, 2, 31), '2026-02-28');
  assert.equal(clampBillingDate(2026, 2, 30), '2026-02-28');
  assert.equal(clampBillingDate(2026, 2, 29), '2026-02-28');

  // Leap year February: 31 -> 2028-02-29
  assert.equal(clampBillingDate(2028, 2, 31), '2028-02-29');
  assert.equal(clampBillingDate(2028, 2, 29), '2028-02-29');

  // 30-day month (April): 31 -> 2026-04-30
  assert.equal(clampBillingDate(2026, 4, 31), '2026-04-30');

  // Monthly renewal rollover
  assert.equal(nextRenewalDate(31, 'monthly', new Date('2026-02-01T00:00:00Z')), '2026-02-28');
  assert.equal(nextRenewalDate(31, 'monthly', new Date('2028-02-01T00:00:00Z')), '2028-02-29');
  assert.equal(nextRenewalDate(31, 'monthly', new Date('2026-03-31T00:00:00Z')), '2026-03-31');
  assert.equal(nextRenewalDate(31, 'monthly', new Date('2026-04-01T00:00:00Z')), '2026-04-30');
});

test('annual renewals use stored billing_month without drifting, and legacy annual entries without billing_month never guess', async () => {
  // Mar-15 annual plan never drifts across Feb, Jun, Nov, Dec
  assert.equal(nextRenewalDate(15, 'annual', new Date('2026-02-01T00:00:00Z'), { billingMonth: 3 }), '2026-03-15');
  assert.equal(nextRenewalDate(15, 'annual', new Date('2026-06-01T00:00:00Z'), { billingMonth: 3 }), '2027-03-15');
  assert.equal(nextRenewalDate(15, 'annual', new Date('2026-11-15T00:00:00Z'), { billingMonth: 3 }), '2027-03-15');
  assert.equal(nextRenewalDate(15, 'annual', new Date('2026-12-15T00:00:00Z'), { billingMonth: 3 }), '2027-03-15');

  // Feb-31 annual plan clamps to Feb 28 (non-leap) and Feb 29 (leap)
  assert.equal(nextRenewalDate(31, 'annual', new Date('2026-01-10T00:00:00Z'), { billingMonth: 2 }), '2026-02-28');
  assert.equal(nextRenewalDate(31, 'annual', new Date('2027-03-01T00:00:00Z'), { billingMonth: 2 }), '2028-02-29');

  const root = await tmp('annual');
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  const env = { BRAINLINK_HOME: home };

  // New annual plan without billing_month is rejected
  await assert.rejects(
    () => addSubscription({ name: 'Missing Month', amount: 120, billing_period: 'annual', billing_day: 15 }, { env }),
    /billing_month/i,
  );

  // Legacy annual entry written without billing_month: must NOT guess!
  await writeFile(
    spendFilePath(env),
    JSON.stringify({
      schema: 1,
      subscriptions: [{
        id: 'legacy-annual-1',
        name: 'Legacy Annual Plan',
        provider: 'LegacyAI',
        amount: 240,
        currency: 'USD',
        billing_period: 'annual',
        billing_day: 15,
        active: true,
      }],
      usage_entries: [],
    }),
  );

  const summary = summarizeSpend(await loadSpend(env), new Date('2026-06-01T00:00:00Z'));
  const legacy = summary.subscriptions[0];
  assert.equal(legacy.billing_month, null);
  assert.equal(legacy.needs_billing_month, true);
  assert.equal(legacy.next_renewal_date, null);

  // Once user sets billing_month = 3, renewal date resolves cleanly and needs_billing_month becomes false
  const updated = await updateSubscription('legacy-annual-1', { billing_month: 3 }, { env, now: new Date('2026-06-01T00:00:00Z') });
  assert.equal(updated.billing_month, 3);
  assert.equal(updated.needs_billing_month, false);
  assert.equal(updated.next_renewal_date, '2027-03-15');
});

test('configured timezone (e.g. Asia/Taipei) governs "this month" and renewal "today" across UTC boundaries', async () => {
  // 2026-11-30T17:00:00Z is 2026-12-01T01:00:00+08:00 in Asia/Taipei (already December!)
  const utcBoundary = new Date('2026-11-30T17:00:00Z');
  const data = {
    schema: 1,
    subscriptions: [{
      id: 'sub-tz',
      name: 'Monthly Plan',
      provider: 'Anthropic',
      amount: 20,
      currency: 'USD',
      billing_period: 'monthly',
      billing_day: 30,
      active: true,
    }],
    usage_entries: [
      { id: 'u-nov', date: '2026-11-30', provider: 'OpenAI', amount: 10, currency: 'USD' },
      { id: 'u-dec', date: '2026-12-01', provider: 'OpenAI', amount: 7.5, currency: 'USD' },
    ],
  };

  const taipei = summarizeSpend(data, utcBoundary, { timeZone: 'Asia/Taipei' });
  assert.equal(taipei.month, '2026-12');
  assert.equal(taipei.today, '2026-12-01');
  assert.equal(taipei.totals_by_currency.USD.usage_this_month, 7.5);
  assert.equal(taipei.subscriptions[0].next_renewal_date, '2026-12-30');

  // Meanwhile in UTC it is still 2026-11-30
  const utc = summarizeSpend(data, utcBoundary, { timeZone: 'UTC' });
  assert.equal(utc.month, '2026-11');
  assert.equal(utc.today, '2026-11-30');
  assert.equal(utc.totals_by_currency.USD.usage_this_month, 10);
  assert.equal(utc.subscriptions[0].next_renewal_date, '2026-11-30');
});

test('per-entry currency (default USD), totals strictly per currency with no FX, monthly & annual periods, and zero-decimal formatting', async () => {
  // Zero-decimal currencies display without decimals and reject fractional amounts at entry
  assert.equal(formatSpendAmount(1500, 'JPY'), 'JPY 1500');
  assert.equal(formatSpendAmount(29000, 'KRW'), 'KRW 29000');
  assert.equal(formatSpendAmount(500000, 'VND'), 'VND 500000');
  assert.equal(formatSpendAmount(20, 'USD'), 'USD 20.00');
  assert.equal(formatSpendAmount(690, 'TWD'), 'TWD 690.00');

  const root = await tmp('currencies');
  const env = { BRAINLINK_HOME: path.join(root, 'home') };
  const now = new Date('2026-11-15T12:00:00Z');

  for (const ccy of ['JPY', 'KRW', 'VND']) {
    await assert.rejects(
      () => addSubscription({ name: `Frac ${ccy}`, amount: 100.5, currency: ccy }, { env, now }),
      new RegExp(`${ccy} amount must be a whole number`, 'i'),
    );
  }

  // Default currency -> USD, monthly
  const claude = await addSubscription(
    { name: 'Claude Max', provider: 'Anthropic', amount: 100, billing_day: 5 },
    { env, now },
  );
  assert.equal(claude.currency, 'USD');
  assert.equal(claude.billing_period, 'monthly');
  assert.equal(claude.monthly_equivalent, 100);
  assert.equal(claude.annual_amount, null);

  // Annual USD subscription: $240/yr -> $20/mo equiv
  const annualUsd = await addSubscription(
    { name: 'Cursor Pro Annual', provider: 'Cursor', amount: 240, currency: 'USD', billing_period: 'annual', billing_month: 11, billing_day: 31 },
    { env, now },
  );
  assert.equal(annualUsd.billing_period, 'annual');
  assert.equal(annualUsd.billing_month, 11);
  assert.equal(annualUsd.annual_amount, 240);
  assert.equal(annualUsd.monthly_equivalent, 20);
  assert.equal(annualUsd.next_renewal_date, '2026-11-30'); // Nov has 30 days

  // TWD subscription (separate currency — NEVER converted to USD)
  const twdSub = await addSubscription(
    { name: 'Local AI Plan', provider: 'TaiwanAI', amount: 690, currency: 'TWD', billing_period: 'monthly', billing_day: 10 },
    { env, now },
  );
  assert.equal(twdSub.currency, 'TWD');

  // Paused EUR subscription should not count toward active monthly totals
  const eurPaused = await addSubscription(
    { name: 'Paused EU Tool', provider: 'Mistral', amount: 30, currency: 'EUR', active: false },
    { env, now },
  );
  assert.equal(eurPaused.next_renewal_date, null);

  // Usage entries in USD (this month + last month) and TWD (this month)
  await addUsageEntry({ date: '2026-11-10', provider: 'OpenAI', model: 'gpt-4.1', amount: 12.5 }, { env, now });
  await addUsageEntry({ date: '2026-10-20', provider: 'OpenAI', model: 'gpt-4.1', amount: 50 }, { env, now });
  await addUsageEntry({ date: '2026-11-12', provider: 'LocalAPI', amount: 310, currency: 'twd' }, { env, now });

  const data = await loadSpend(env);
  const summary = summarizeSpend(data, now);

  assert.equal(summary.fx_conversion, false);
  assert.equal(summary.active_subscriptions_count, 3);
  assert.deepEqual(Object.keys(summary.totals_by_currency).sort(), ['TWD', 'USD']);

  // USD totals: $100/mo + $240/yr ($20/mo equiv) + $12.50 this month = $132.50 combined monthly equiv
  assert.equal(summary.totals_by_currency.USD.monthly_subscriptions, 100);
  assert.equal(summary.totals_by_currency.USD.annual_subscriptions_total, 240);
  assert.equal(summary.totals_by_currency.USD.annual_subscriptions_monthly_equiv, 20);
  assert.equal(summary.totals_by_currency.USD.subscriptions_monthly_equiv, 120);
  assert.equal(summary.totals_by_currency.USD.usage_this_month, 12.5);
  assert.equal(summary.totals_by_currency.USD.usage_all_time, 62.5);
  assert.equal(summary.totals_by_currency.USD.combined_monthly_equiv, 132.5);

  // TWD totals strictly separate: 690/mo + 310 this month = 1000
  assert.equal(summary.totals_by_currency.TWD.monthly_subscriptions, 690);
  assert.equal(summary.totals_by_currency.TWD.usage_this_month, 310);
  assert.equal(summary.totals_by_currency.TWD.combined_monthly_equiv, 1000);

  // Update and delete round-trip
  const updated = await updateSubscription(claude.id, { amount: 200 }, { env, now });
  assert.equal(updated.amount, 200);
  await deleteSubscription(twdSub.id, { env });
  const afterDelete = await loadSpend(env);
  assert.equal(afterDelete.subscriptions.some((s) => s.id === twdSub.id), false);
});

test('concurrent writes: 10 parallel addUsageEntry calls + an add during CSV import preserve every entry', async () => {
  const root = await tmp('concurrency');
  const env = { BRAINLINK_HOME: path.join(root, 'home') };

  // 10 parallel addUsageEntry calls
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => addUsageEntry(
      { date: '2026-11-15', provider: `Parallel-${i}`, amount: i + 1, currency: 'USD' },
      { env },
    )),
  );
  const afterTen = await loadSpend(env);
  assert.equal(afterTen.usage_entries.length, 10, 'All 10 parallel usage adds must be persisted');

  // Concurrent CSV import (5 rows) + single addUsageEntry at the same time
  const csv = [
    'date,provider,amount,currency',
    '2026-11-16,CSV-1,1,USD',
    '2026-11-16,CSV-2,2,USD',
    '2026-11-16,CSV-3,3,USD',
    '2026-11-16,CSV-4,4,USD',
    '2026-11-16,CSV-5,5,USD',
  ].join('\n');

  await Promise.all([
    importUsageCsv(csv, { env }),
    addUsageEntry({ date: '2026-11-16', provider: 'Concurrent-Add', amount: 9.99, currency: 'USD' }, { env }),
  ]);

  const finalData = await loadSpend(env);
  assert.equal(finalData.usage_entries.length, 16, 'All 10 + 5 CSV + 1 concurrent add = 16 entries must be persisted');
  assert.ok(finalData.usage_entries.some((e) => e.provider === 'Concurrent-Add'));
  assert.ok(finalData.usage_entries.some((e) => e.provider === 'CSV-5'));
});

test('CSV import validates strictly, enforces row cap, rejects negative/NaN amounts and unknown currencies atomically', async () => {
  const root = await tmp('csv');
  const env = { BRAINLINK_HOME: path.join(root, 'home') };

  // Valid multi-currency CSV (currency defaults to USD when omitted)
  const validCsv = [
    'date,provider,amount,currency,model,tokens_in,tokens_out,notes',
    '2026-11-01,OpenAI,4.25,USD,gpt-4.1,1000,500,"Quoted, note"',
    '2026-11-02,Anthropic,12.00,,claude-sonnet-4,,,default USD',
    '2026-11-03,DeepSeek,150,TWD,deepseek-v3,,,',
  ].join('\n');
  const ok = await importUsageCsv(validCsv, { env });
  assert.equal(ok.imported, 3);
  assert.equal(ok.entries[1].currency, 'USD');
  assert.equal(ok.entries[0].notes, 'Quoted, note');

  // Negative amount rejected — leaves stored entries untouched
  await assert.rejects(
    () => importUsageCsv('date,provider,amount,currency\n2026-11-05,OpenAI,-5.00,USD\n', { env }),
    /CSV row 2:.*non-negative/i,
  );

  // NaN / non-numeric amount rejected
  await assert.rejects(
    () => importUsageCsv('date,provider,amount,currency\n2026-11-05,OpenAI,NaN,USD\n', { env }),
    /CSV row 2:.*number/i,
  );
  await assert.rejects(
    () => importUsageCsv('date,provider,amount,currency\n2026-11-05,OpenAI,12abc,USD\n', { env }),
    /CSV row 2:.*number/i,
  );

  // Unknown currency rejected
  await assert.rejects(
    () => importUsageCsv('date,provider,amount,currency\n2026-11-05,OpenAI,10,XYZ\n', { env }),
    /CSV row 2:.*Unsupported currency "XYZ"/i,
  );

  // Invalid calendar date rejected
  await assert.rejects(
    () => importUsageCsv('date,provider,amount\n2026-02-30,OpenAI,10\n', { env }),
    /CSV row 2:.*Invalid calendar date/i,
  );

  // Row cap exceeded (> MAX_CSV_ROWS) rejected
  const header = 'date,provider,amount';
  const tooManyRows = [header, ...Array.from({ length: MAX_CSV_ROWS + 1 }, () => '2026-11-01,OpenAI,1')].join('\n');
  await assert.rejects(
    () => importUsageCsv(tooManyRows, { env }),
    /row cap/i,
  );

  // Atomic guarantee: still only the original 3 valid entries stored
  const stored = await loadSpend(env);
  assert.equal(stored.usage_entries.length, 3);
});

test('vault-isolation guard refuses to write spend.json inside any configured vault', async () => {
  const root = await tmp('vault-guard');
  const vaultDir = path.join(root, 'my-vault');
  const homeInsideVault = path.join(vaultDir, 'nested-home');
  const userHome = path.join(root, 'user');
  await mkdir(homeInsideVault, { recursive: true });
  await mkdir(userHome, { recursive: true });

  const env = { BRAINLINK_HOME: homeInsideVault };
  const vaults = [{ name: 'MyVault', path: vaultDir, private: false }];

  await assert.rejects(
    () => addSubscription({ name: 'Blocked', amount: 10 }, { env, vaults }),
    /Refusing to write spend\.json inside configured vault "MyVault"/,
  );
  await assert.rejects(() => stat(spendFilePath(env)), { code: 'ENOENT' });

  // Also verified end-to-end through Setup HTTP route
  const cfg = normalize({ vaults });
  await saveConfig(cfg, path.join(homeInsideVault, 'config.json'));
  const setup = await startSetup({
    env,
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${setup.port}/api/spend/subscriptions`, {
      method: 'POST',
      headers: { 'X-BrainLink-Token': setup.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Blocked HTTP', amount: 10 }),
    });
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.match(json.error, /Refusing to write spend\.json inside configured vault/);
    await assert.rejects(() => stat(spendFilePath(env)), { code: 'ENOENT' });
  } finally {
    setup.server.close();
  }
});

test('spend.json stays in appHome (never in a vault), is never exposed by MCP, and Setup routes require X-BrainLink-Token', async () => {
  const root = await tmp('isolation');
  const vaultDir = path.join(root, 'vault');
  const home = path.join(root, 'home');
  const userHome = path.join(root, 'user');
  await mkdir(vaultDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });

  const env = { BRAINLINK_HOME: home };
  const cfg = normalize({ timezone: 'Asia/Taipei', vaults: [{ name: 'Main', path: vaultDir, private: false }] });
  await saveConfig(cfg, path.join(home, 'config.json'));

  const setup = await startSetup({
    env,
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });

  try {
    // 1. Unauthenticated requests must be rejected with 401
    for (const [method, urlPath] of [
      ['GET', '/api/spend'],
      ['POST', '/api/spend/subscriptions'],
      ['POST', '/api/spend/usage'],
      ['POST', '/api/spend/import-csv'],
    ]) {
      const r = await fetch(`http://127.0.0.1:${setup.port}${urlPath}`, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(r.status, 401, `${method} ${urlPath} must require Setup token`);
    }

    // 2. Authenticated create + read works and rejects invalid payloads with 400
    const headers = { 'X-BrainLink-Token': setup.token, 'Content-Type': 'application/json' };
    const badCurrency = await fetch(`http://127.0.0.1:${setup.port}/api/spend/subscriptions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Bad', amount: 10, currency: 'ZZZ' }),
    });
    assert.equal(badCurrency.status, 400);

    const addSubRes = await fetch(`http://127.0.0.1:${setup.port}/api/spend/subscriptions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'SPEND_CANARY_SUB_9988',
        provider: 'Anthropic',
        amount: 120,
        currency: 'USD',
        billing_period: 'annual',
        billing_month: 3,
        billing_day: 31,
      }),
    });
    assert.equal(addSubRes.status, 200);
    const addSubJson = await addSubRes.json();
    assert.equal(addSubJson.subscription.annual_amount, 120);
    assert.equal(addSubJson.subscription.monthly_equivalent, 10);
    assert.equal(addSubJson.subscription.billing_month, 3);

    const getRes = await fetch(`http://127.0.0.1:${setup.port}/api/spend`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.subscriptions.length, 1);
    assert.equal(getJson.summary.timezone, 'Asia/Taipei');
    assert.deepEqual(getJson.zero_decimal_currencies, ['JPY', 'KRW', 'VND']);
    assert.equal(getJson.summary.totals_by_currency.USD.annual_subscriptions_total, 120);
    assert.equal(getJson.summary.totals_by_currency.USD.annual_subscriptions_monthly_equiv, 10);

    // 3. spend.json exists in appHome, NOT inside the vault
    const spStat = await stat(spendFilePath(env));
    assert.ok(spStat.isFile());
    const vaultFiles = await readdir(vaultDir);
    assert.ok(!vaultFiles.includes('spend.json'), 'spend.json must NEVER be written inside a Markdown vault');

    // 4. MCP exposes ZERO spend tools and vault_search cannot see spend data
    const ctx = createContext(cfg, env);
    const mcp = createMcp(ctx);
    const toolsRes = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const toolNames = (toolsRes?.result?.tools || []).map((t) => t.name);
    assert.ok(!toolNames.some((n) => /spend|subscription/i.test(n)), 'MCP must never expose any spend tool');

    const searchRes = await mcp.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'vault_search', arguments: { query: 'SPEND_CANARY_SUB_9988' } },
    });
    assert.ok(!JSON.stringify(searchRes).includes('SPEND_CANARY_SUB_9988'), 'vault_search must never surface spend.json');
  } finally {
    setup.server.close();
  }
});
