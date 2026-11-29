import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalize, saveConfig } from '../src/config.mjs';
import { logActivity } from '../src/runtime.mjs';
import { createProposalInbox } from '../src/proposal-inbox.mjs';
import { appendErrata, defaultErrataPath } from '../src/errata.mjs';
import { startSetup } from '../src/setup.mjs';

const tmp = (name) => mkdtemp(path.join(tmpdir(), `brainlink-board-${name}-`));

test('Agent Status Board aggregates waiting counts and agent activity while NEVER leaking private-vault titles, private frontmatter, excluded handoffs, or retrieved_notes paths', async () => {
  const root = await tmp('priv-canary');
  const sharedDir = path.join(root, 'shared-vault');
  const privateDir = path.join(root, 'private-vault');
  const home = path.join(root, 'home');
  const userHome = path.join(root, 'user');

  await mkdir(path.join(sharedDir, 'Handoffs'), { recursive: true });
  await mkdir(path.join(sharedDir, 'ExcludedSecret'), { recursive: true });
  await mkdir(path.join(sharedDir, 'Decisions'), { recursive: true });
  await mkdir(path.join(privateDir, 'Decisions'), { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });

  const privateVaultDecisionCanary = 'PRIVATE_VAULT_DECISION_CANARY_9911';
  const privateVaultProposalCanary = 'PRIVATE_VAULT_PROPOSAL_CANARY_8822';
  const privateFmDecisionCanary = 'PRIVATE_FM_DECISION_CANARY_7733';
  const excludedHandoffCanary = 'EXCLUDED_HANDOFF_CANARY_6644';
  const retrievedNotePathCanary = 'Shared/SECRET_RETRIEVED_PATH_5544.md';
  const sharedDecisionTitle = 'Pricing Model Review';
  const sharedHandoffTitle = 'Finish v1.6 release checklist';

  await writeFile(path.join(sharedDir, '.brainlinkignore'), 'ExcludedSecret/\n');
  await writeFile(
    path.join(sharedDir, 'Decisions', `${sharedDecisionTitle}.md`),
    `---\ntype: decision\nreview_date: 2025-01-01\n---\n# ${sharedDecisionTitle}\nNeeds review.\n`,
  );
  await writeFile(
    path.join(sharedDir, 'Decisions', `${privateFmDecisionCanary}.md`),
    `---\ntype: decision\nprivate: true\nreview_date: 2025-01-01\n---\n# ${privateFmDecisionCanary}\nHidden.\n`,
  );
  await writeFile(
    path.join(privateDir, 'Decisions', `${privateVaultDecisionCanary}.md`),
    `---\ntype: decision\nreview_date: 2025-01-01\n---\n# ${privateVaultDecisionCanary}\nWhole private vault.\n`,
  );
  await writeFile(
    path.join(sharedDir, 'Handoffs', '2026-11-28-1000-from-claude-to-codex-shared-handoff.md'),
    `---\ntype: handoff\nstatus: open\nto: "Codex"\nsubject: "${sharedHandoffTitle}"\nwritten_at: 2026-11-28T10:00:00Z\n---\n# ${sharedHandoffTitle}\nPlease check.\n`,
  );
  await writeFile(
    path.join(sharedDir, 'Handoffs', '2026-11-28-1005-from-claude-to-codex-private-handoff.md'),
    `---\ntype: handoff\nprivate: true\nstatus: open\nto: "Codex"\nsubject: "${excludedHandoffCanary}"\nwritten_at: 2026-11-28T10:05:00Z\n---\n# ${excludedHandoffCanary}\nHidden.\n`,
  );
  await writeFile(
    path.join(sharedDir, 'ExcludedSecret', `${excludedHandoffCanary}.md`),
    `---\ntype: handoff\nfrom: Claude\nto: Codex\n---\n# ${excludedHandoffCanary}\nHidden.\n`,
  );

  const env = { BRAINLINK_HOME: home };
  const cfg = normalize({
    vaults: [
      { name: 'Shared', path: sharedDir, private: false },
      { name: 'PrivateVault', path: privateDir, private: true },
    ],
    handoff: { vault: 'Shared', folder: 'Handoffs' },
    ai_agents: [
      { id: 'agent-1', name: 'Claude Work', kind: 'local', preset_client_id: 'claude-desktop', token_hash: 'h1', connected: true },
      { id: 'agent-2', name: 'Unused Bot', kind: 'local', preset_client_id: 'cursor', token_hash: 'h2', connected: false },
    ],
  });
  await saveConfig(cfg, path.join(home, 'config.json'));

  // Log activity with retrieved_notes (must NEVER appear on the board!)
  await logActivity(env, {
    at: new Date().toISOString(),
    agent: 'Claude Work',
    tool: 'vault_search',
    ok: true,
    retrieved_notes: [retrievedNotePathCanary],
  });

  // Add one shared pending proposal and one private-vault pending proposal
  const inbox = createProposalInbox({ home });
  await inbox.add({
    vault: 'Shared',
    vaultPath: sharedDir,
    path: 'Inbox/Shared Draft Note.md',
    content: '# Shared Draft Note\n\nBody text\n',
    tool: 'propose_note',
    agent: 'Claude Work',
  });
  await inbox.add({
    vault: 'PrivateVault',
    vaultPath: privateDir,
    path: `Inbox/${privateVaultProposalCanary}.md`,
    content: `# ${privateVaultProposalCanary}\n\nSecret private body\n`,
    tool: 'propose_note',
    agent: 'Claude Work',
  });

  // Add one open errata item
  await appendErrata(
    { kind: 'miss', verbatim_text: 'ERRATA_VERBATIM_CANARY_4433', session_id: 's1', ai_platform: 'claude' },
    { file: defaultErrataPath(env) },
  );

  const setup = await startSetup({
    env,
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });

  try {
    const unauth = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`);
    assert.equal(unauth.status, 401, 'Unauthenticated /api/agent-board must be rejected');

    const res = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(res.status, 200);
    const rawText = await res.text();

    // Ironclad privacy canary assertions — NONE of these may ever appear in /api/agent-board
    assert.ok(!rawText.includes(privateVaultDecisionCanary), 'Private vault decision title must NEVER appear');
    assert.ok(!rawText.includes(privateVaultProposalCanary), 'Private vault proposal title must NEVER appear');
    assert.ok(!rawText.includes(privateFmDecisionCanary), 'Private frontmatter decision title must NEVER appear');
    assert.ok(!rawText.includes(excludedHandoffCanary), 'Excluded folder handoff must NEVER appear');
    assert.ok(!rawText.includes(retrievedNotePathCanary), 'retrieved_notes path must NEVER appear');
    assert.ok(!rawText.includes('ERRATA_VERBATIM_CANARY_4433'), 'Errata verbatim text must not leak onto board');

    const body = JSON.parse(rawText);
    // Counts include private-vault items accurately without revealing their titles
    assert.equal(body.waiting.pending_proposals_count, 2);
    assert.equal(body.waiting.private_proposals_count, 1);
    assert.equal(body.waiting.pending_proposals.length, 1);
    assert.equal(body.waiting.pending_proposals[0].title, 'Shared Draft Note');

    assert.equal(body.waiting.due_decisions_count, 2);
    assert.equal(body.waiting.private_due_decisions_count, 1);
    assert.equal(body.waiting.due_decisions.length, 1);
    assert.equal(body.waiting.due_decisions[0].title, sharedDecisionTitle);

    assert.equal(body.waiting.pending_handoffs_count, 1);
    assert.equal(body.waiting.open_errata_count, 1);

    // Agent statuses
    const claude = body.agents.find((a) => a.name === 'Claude Work');
    const unused = body.agents.find((a) => a.name === 'Unused Bot');
    assert.equal(claude.status, 'active_recent');
    assert.equal(claude.last_tool, 'vault_search');
    assert.equal(claude.calls_24h, 1);
    assert.equal(unused.status, 'never_connected');
  } finally {
    setup.server.close();
  }
});

test('Agent Status Board reports clean honest empty state on fresh install', async () => {
  const root = await tmp('empty');
  const home = path.join(root, 'home');
  const userHome = path.join(root, 'user');
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  await saveConfig(normalize({ vaults: [] }), path.join(home, 'config.json'));

  const setup = await startSetup({
    env: { BRAINLINK_HOME: home },
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });
  try {
    const unauth = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`);
    assert.equal(unauth.status, 401, 'Unauthenticated /api/agent-board must be rejected');

    const res = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.agents, []);
    assert.equal(body.waiting.total, 0);
  } finally {
    setup.server.close();
  }
});

test('Agent Status Board counts private handoff vault items without revealing titles or paths', async () => {
  const root = await tmp('priv-handoff');
  const privateDir = path.join(root, 'private-vault');
  const home = path.join(root, 'home');
  const userHome = path.join(root, 'user');
  await mkdir(path.join(privateDir, 'Handoffs'), { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });

  const privateHandoffCanary = 'PRIVATE_HANDOFF_VAULT_CANARY_3322';
  await writeFile(
    path.join(privateDir, 'Handoffs', '2026-11-28-1100-from-claude-to-codex-secret-handoff.md'),
    `---\ntype: handoff\nstatus: open\nto: "Codex"\nsubject: "${privateHandoffCanary}"\nwritten_at: 2026-11-28T11:00:00Z\n---\n# ${privateHandoffCanary}\nPrivate handoff body.\n`,
  );

  const env = { BRAINLINK_HOME: home };
  await saveConfig(normalize({
    vaults: [{ name: 'PrivateVault', path: privateDir, private: true }],
    handoff: { vault: 'PrivateVault', folder: 'Handoffs' },
  }), path.join(home, 'config.json'));

  const setup = await startSetup({
    env,
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assert.ok(!rawText.includes(privateHandoffCanary), 'Private handoff vault subject must NEVER appear');
    const body = JSON.parse(rawText);
    assert.equal(body.waiting.pending_handoffs_count, 1);
    assert.equal(body.waiting.private_handoffs_count, 1);
    assert.deepEqual(body.waiting.pending_handoffs, []);
  } finally {
    setup.server.close();
  }
});

test('Agent Status Board reports stdio Apps grouped by platform + client_role without leaking paths', async () => {
  const root = await tmp('stdio-apps');
  const home = path.join(root, 'home');
  const userHome = path.join(root, 'user');
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  const env = { BRAINLINK_HOME: home };
  await saveConfig(normalize({ vaults: [] }), path.join(home, 'config.json'));

  const now = Date.now();
  const recentIso = new Date(now - 5 * 60 * 1000).toISOString();
  const recentIso2 = new Date(now - 2 * 60 * 1000).toISOString();
  const idleIso = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const oldIso = new Date(now - 30 * 60 * 60 * 1000).toISOString();
  const stdioPathCanary = 'Shared/STDIO_RETRIEVED_CANARY_1199.md';

  // Realistic stdio entries written by `brainlink serve` (agent: null, platform set)
  await logActivity(env, {
    at: recentIso,
    agent: null,
    platform: 'Claude',
    client_role: 'unknown',
    mode: 'stdio',
    tool: 'vault_search',
    ok: true,
    retrieved_notes: [stdioPathCanary],
  });
  await logActivity(env, {
    at: recentIso2,
    agent: null,
    platform: 'Claude',
    client_role: 'unknown',
    mode: 'stdio',
    tool: 'context_packet',
    ok: true,
    retrieved_notes: [stdioPathCanary],
  });
  await logActivity(env, {
    at: recentIso,
    agent: null,
    platform: 'ChatGPT Codex',
    client_role: 'architect',
    mode: 'stdio',
    tool: 'vault_read_note',
    ok: true,
  });
  await logActivity(env, {
    at: idleIso,
    agent: null,
    platform: 'Cursor',
    mode: 'stdio',
    tool: 'vault_recent',
    ok: true,
  });
  await logActivity(env, {
    at: oldIso,
    agent: null,
    platform: 'Cursor',
    mode: 'stdio',
    tool: 'vault_search',
    ok: true,
  });
  // Setup internal health check should not appear as a user app connection
  await logActivity(env, {
    at: recentIso2,
    agent: null,
    platform: 'HealthCheckNoise',
    mode: 'health-check',
    tool: 'brain_brief',
    ok: true,
  });

  const setup = await startSetup({
    env,
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assert.ok(!rawText.includes(stdioPathCanary), 'stdio retrieved_notes path must NEVER appear in Apps');
    assert.ok(!rawText.includes('HealthCheckNoise'), 'internal health-check entries must not appear in Apps');

    const body = JSON.parse(rawText);
    assert.equal(body.apps.length, 3);

    const claude = body.apps.find((a) => a.platform === 'Claude');
    assert.equal(claude.client_role, null);
    assert.equal(claude.status, 'active_recent');
    assert.equal(claude.last_tool, 'context_packet');
    assert.equal(claude.calls_24h, 2);
    assert.ok(claude.last_seen_at);

    const codex = body.apps.find((a) => a.platform === 'ChatGPT Codex');
    assert.equal(codex.client_role, 'architect');
    assert.equal(codex.status, 'active_recent');
    assert.equal(codex.last_tool, 'vault_read_note');
    assert.equal(codex.calls_24h, 1);

    const cursor = body.apps.find((a) => a.platform === 'Cursor');
    assert.equal(cursor.client_role, null);
    assert.equal(cursor.status, 'idle');
    assert.equal(cursor.last_tool, 'vault_recent');
    assert.equal(cursor.calls_24h, 1);
  } finally {
    setup.server.close();
  }
});

test('Agent Status Board treats shared-vault drafts with private frontmatter and renamed/case-variant private vault drafts as private (count only)', async () => {
  const root = await tmp('draft-priv-match');
  const sharedDir = path.join(root, 'shared-vault');
  const privateDir = path.join(root, 'private-vault');
  const home = path.join(root, 'home');
  const userHome = path.join(root, 'user');
  await mkdir(sharedDir, { recursive: true });
  await mkdir(privateDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });

  const env = { BRAINLINK_HOME: home };
  await saveConfig(normalize({
    vaults: [
      { name: 'Shared', path: sharedDir, private: false },
      { name: 'PrivateVault', path: privateDir, private: true },
    ],
  }), path.join(home, 'config.json'));

  const sharedPrivateDraftCanary = 'SHARED_PRIVATE_FM_DRAFT_CANARY_7001';
  const spacedPrivateDraftCanary = 'SPACED_PRIVATE_FM_DRAFT_CANARY_7002';
  const caseVariantVaultCanary = 'CASE_VARIANT_PRIV_VAULT_CANARY_7003';
  const renamedVaultPathCanary = 'RENAMED_PRIV_VAULT_PATH_CANARY_7004';

  const inbox = createProposalInbox({ home });
  // 1. Shared vault draft with standard private: true frontmatter
  await inbox.add({
    vault: 'Shared',
    vaultPath: sharedDir,
    path: `Inbox/${sharedPrivateDraftCanary}.md`,
    content: `---\nprivate: true\n---\n# ${sharedPrivateDraftCanary}\nHidden.\n`,
    tool: 'propose_note',
    agent: 'Claude Work',
  });
  // 2. Shared vault draft with spaced `private : true` frontmatter
  await inbox.add({
    vault: 'Shared',
    vaultPath: sharedDir,
    path: `Inbox/${spacedPrivateDraftCanary}.md`,
    content: `---\nprivate : true\n---\n# ${spacedPrivateDraftCanary}\nHidden spaced.\n`,
    tool: 'propose_note',
    agent: 'Claude Work',
  });
  // 3. Private vault draft with different vault-name casing
  await inbox.add({
    vault: 'privatevault',
    vaultPath: privateDir,
    path: `Inbox/${caseVariantVaultCanary}.md`,
    content: `# ${caseVariantVaultCanary}\nCase variant.\n`,
    tool: 'propose_note',
    agent: 'Claude Work',
  });
  // 4. Private vault draft whose vault name was later renamed, matched via vault_ref (path hash)
  await inbox.add({
    vault: 'OldPrivateVaultName',
    vaultPath: privateDir,
    path: `Inbox/${renamedVaultPathCanary}.md`,
    content: `# ${renamedVaultPathCanary}\nMatched by path hash.\n`,
    tool: 'propose_note',
    agent: 'Claude Work',
  });
  // 5. Normal visible shared draft
  await inbox.add({
    vault: 'Shared',
    vaultPath: sharedDir,
    path: 'Inbox/Visible Shared Draft.md',
    content: '# Visible Shared Draft\n\nPublic content.\n',
    tool: 'propose_note',
    agent: 'Claude Work',
  });

  const setup = await startSetup({
    env,
    home: userHome,
    os: 'win32',
    port: 0,
    openUrl: null,
    useCli: false,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${setup.port}/api/agent-board`, {
      headers: { 'X-BrainLink-Token': setup.token },
    });
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assert.ok(!rawText.includes(sharedPrivateDraftCanary), 'Shared draft with private: true frontmatter must NEVER leak');
    assert.ok(!rawText.includes(spacedPrivateDraftCanary), 'Shared draft with spaced private : true frontmatter must NEVER leak');
    assert.ok(!rawText.includes(caseVariantVaultCanary), 'Case-variant private vault draft must NEVER leak');
    assert.ok(!rawText.includes(renamedVaultPathCanary), 'Path-matched private vault draft must NEVER leak');

    const body = JSON.parse(rawText);
    assert.equal(body.waiting.pending_proposals_count, 5);
    assert.equal(body.waiting.private_proposals_count, 4);
    assert.equal(body.waiting.pending_proposals.length, 1);
    assert.equal(body.waiting.pending_proposals[0].title, 'Visible Shared Draft');
  } finally {
    setup.server.close();
  }
});
