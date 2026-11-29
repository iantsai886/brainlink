// Read-only Agent Status Board: aggregates connected AI agent activity and items waiting
// on owner approval using data BrainLink already produces (activity.jsonl, proposal inbox,
// handoffs, due decision reviews, open errata, Twin profiles).
//
// Strict privacy boundary (no "local owner view" exceptions):
// - NEVER returns `retrieved_notes` paths from activity logs.
// - NEVER returns note titles, paths, or bodies from `private: true` vaults (counts only).
// - Reuses existing privacy-filtered helpers for shared vaults (private frontmatter and
//   excluded folders are never surfaced).

import path from 'node:path';
import { appHome } from './app-home.mjs';
import { readActivity } from './runtime.mjs';
import { createProposalInbox } from './proposal-inbox.mjs';
import { listHandoffs } from './writes.mjs';
import { listDecisionReviews } from './decision-reviews.mjs';
import { listErrata, defaultErrataPath } from './errata.mjs';
import { twinProfileStatus } from './twin-profiles.mjs';
import { publicAgent } from './mcp-agents.mjs';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

function toMs(iso) {
  const t = Date.parse(String(iso || ''));
  return Number.isFinite(t) ? t : 0;
}

export async function buildAgentStatusBoard({ cfg, env = process.env, ctx, now = new Date() }) {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const home = appHome(env);
  const privateVaults = new Set((cfg.vaults || []).filter((v) => v?.private === true).map((v) => v.name));

  // 1. Recent activity (strictly strip retrieved_notes paths; keep only metadata)
  const rawActivity = await readActivity(env, 200).catch(() => []);
  const activity = Array.isArray(rawActivity) ? rawActivity : [];

  // Map Twin profile names per agent ID
  const profileStatus = twinProfileStatus(cfg);
  const agentProfiles = new Map();
  for (const profile of profileStatus.profiles || []) {
    for (const a of profile.agents || []) {
      const list = agentProfiles.get(a.id) || [];
      list.push(profile.name);
      agentProfiles.set(a.id, list);
    }
  }

  // Aggregate per-agent status from cfg.ai_agents + activity (never exposing tokens or retrieved_notes)
  const agents = (cfg.ai_agents || []).map((rawAgent) => {
    const pub = publicAgent(rawAgent);
    const matching = activity.filter((e) => e && e.agent && String(e.agent) === String(pub.name));
    let lastSeenMs = toMs(pub.last_seen_at);
    let lastTool = '';
    let calls24h = 0;
    for (const entry of matching) {
      const t = toMs(entry.at || entry.timestamp);
      if (t >= nowMs - ONE_DAY_MS) calls24h++;
      if (t >= lastSeenMs) {
        lastSeenMs = t;
        lastTool = String(entry.tool || '');
      }
    }
    let status = 'never_connected';
    if (pub.revoked) status = 'revoked';
    else if (lastSeenMs > 0 && nowMs - lastSeenMs <= ONE_HOUR_MS) status = 'active_recent';
    else if (lastSeenMs > 0 || pub.connected) status = 'idle';

    return {
      id: pub.id,
      name: pub.name,
      kind: pub.kind,
      preset_client_id: pub.preset_client_id || null,
      profiles: agentProfiles.get(pub.id) || [],
      status,
      last_seen_at: lastSeenMs > 0 ? new Date(lastSeenMs).toISOString() : null,
      last_tool: lastTool || null,
      calls_24h: calls24h,
    };
  });

  // 2. Pending AI note proposals (private-vault proposals counted ONLY; zero titles/paths)
  let pendingProposalsCount = 0;
  let privateProposalsCount = 0;
  const pendingProposals = [];
  try {
    const inbox = createProposalInbox({ home });
    const allPending = await inbox.listPending();
    const items = Array.isArray(allPending) ? allPending : [];
    pendingProposalsCount = items.length;
    for (const item of items) {
      if (privateVaults.has(item.vault)) {
        privateProposalsCount++;
      } else if (pendingProposals.length < 5) {
        const label = path.posix.basename(String(item.path || ''), '.md') || 'Untitled draft';
        pendingProposals.push({
          id: item.id,
          vault: item.vault,
          title: label,
          agent: item.agent || 'AI',
          created_at: item.created_at || null,
        });
      }
    }
  } catch {}

  // 3. Pending handoffs waiting for pickup (private handoff vault counted ONLY; zero titles/paths)
  let pendingHandoffsCount = 0;
  let privateHandoffsCount = 0;
  const pendingHandoffs = [];
  try {
    const handoffVault = cfg.handoff?.vault || '';
    if (handoffVault && ctx.enabled.includes(handoffVault)) {
      const allHandoffs = await listHandoffs(ctx, { limit: 50 });
      const rows = Array.isArray(allHandoffs) ? allHandoffs : [];
      const acked = new Set(rows.map((item) => String(item.ack_of || '').trim()).filter(Boolean));
      const unpicked = rows.filter((item) => {
        const st = String(item.status || '').toLowerCase();
        if (st === 'done' || st === 'closed' || st === 'acknowledged') return false;
        const base = path.posix.basename(String(item.path || ''));
        if (acked.has(item.path) || acked.has(base)) return false;
        return true;
      });
      pendingHandoffsCount = unpicked.length;
      if (privateVaults.has(handoffVault)) {
        privateHandoffsCount = unpicked.length;
      } else {
        for (const item of unpicked.slice(0, 5)) {
          pendingHandoffs.push({
            title: item.subject || 'Handoff',
            from: item.from || '',
            to: item.to || '',
            sent_at: item.sent_at || null,
          });
        }
      }
    }
  } catch {}

  // 4. Due decision reviews (reusing listDecisionReviews; private vaults counted ONLY; zero titles/paths)
  let dueDecisionsCount = 0;
  let privateDueDecisionsCount = 0;
  const dueDecisions = [];
  for (const vaultName of ctx.enabled || []) {
    try {
      const due = await listDecisionReviews(ctx, vaultName, { today, limit: 50 });
      const items = Array.isArray(due) ? due : [];
      dueDecisionsCount += items.length;
      if (privateVaults.has(vaultName)) {
        privateDueDecisionsCount += items.length;
      } else {
        for (const d of items) {
          if (dueDecisions.length < 5) {
            dueDecisions.push({
              vault: vaultName,
              title: d.title || 'Decision review',
              review_date: d.review_date || null,
            });
          }
        }
      }
    } catch {}
  }

  // 5. Open errata count (count only; never exposes verbatim user text on the board)
  let openErrataCount = 0;
  try {
    const openErrata = await listErrata({ file: defaultErrataPath(env), status: 'open' });
    openErrataCount = Array.isArray(openErrata) ? openErrata.length : 0;
  } catch {}

  const totalWaiting = pendingProposalsCount + pendingHandoffsCount + dueDecisionsCount + openErrataCount;

  return {
    generated_at: new Date(nowMs).toISOString(),
    agents,
    waiting: {
      total: totalWaiting,
      pending_proposals_count: pendingProposalsCount,
      private_proposals_count: privateProposalsCount,
      pending_proposals: pendingProposals,
      pending_handoffs_count: pendingHandoffsCount,
      private_handoffs_count: privateHandoffsCount,
      pending_handoffs: pendingHandoffs,
      due_decisions_count: dueDecisionsCount,
      private_due_decisions_count: privateDueDecisionsCount,
      due_decisions: dueDecisions,
      open_errata_count: openErrataCount,
    },
  };
}
