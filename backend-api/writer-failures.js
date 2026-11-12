// ===========================================================================
// Writer-failure watch. An n8n article writer that fails part-way (the website's
// hosting refuses n8n, an AI step errors, …) stops BEFORE its own Airtable step, so
// its Article Writer row sits on "Write Article" with no link and no reason. Karim
// saw exactly that in Nov 2026 while Hostinger's bot protection was blocking n8n.
//
// Every 10 minutes the scheduler's leader reads n8n's newest FAILED runs (read-only),
// finds the Article Writer row each run was writing, and records what happened:
//   • this run created a WordPress draft → WordPress URL + "Article Complete"
//   • the row already had a draft from an earlier run → back to "Article Complete"
//   • nothing reached WordPress → "Gate Failed" (or "Not Started" where the table has
//     no Gate Failed option), so setting "Write Article" again re-runs it
//   • always a plain-English note in "Verification Notes" (column created if missing)
// Guardrails: only rows still on "Write Article" and untouched since the failure; only a
// site's own Article Writer table as configured in Sentinel; never the publish gate's
// deliberate stop (it writes its own note) or a manual test run from the n8n editor;
// the dashboard kill switch forces a dry run; WRITER_FAILWATCH=off disables the timer.
// ===========================================================================
import { db } from './supabase.js';
import * as airtable from './airtable.js';

const STATE_KEY = 'writer_failwatch';
const FIRST_RUN_WINDOW_MS = 24 * 3600 * 1000;   // with no saved state, look back one day
const UNTOUCHED_MARGIN_MS = 90 * 1000;          // the failing run's own early Airtable writes
const TIMEOUT_MS = 30000;
const REC = /^rec[A-Za-z0-9]{14}$/;
// The pages a host's bot protection serves instead of WordPress (LiteSpeed reCAPTCHA,
// LiteSpeed/Hostinger 403, Hostinger CDN). n8n reports these as "Forbidden - perhaps
// check your credentials?", which is misleading: WordPress never saw the request.
const HOSTING_BLOCK_RE = /Bot Verification|lsrecaptcha|Access to this resource on the server is denied|hcdn-cgi/i;
const WP_STATUSES = new Set(['draft', 'publish', 'pending', 'private', 'future']);

// ── reading an n8n execution (pure) ─────────────────────────────────────────
const runDataOf = (exec) => (exec && exec.data && exec.data.resultData && exec.data.resultData.runData) || {};
const nodesOf = (exec) => ((exec && exec.workflowData && exec.workflowData.nodes) || []);
function itemsOf(run) {
  const out = [];
  for (const branch of ((run && run.data && run.data.main) || [])) for (const it of (branch || [])) if (it && it.json) out.push(it.json);
  return out;
}

// The Article Writer record a run was writing: the trigger's ?recordID=… (or the id a parent
// workflow handed this sub-workflow), else the record the "get article" step read. Never a
// guess from other steps: an Airtable search (e.g. "Previous Posts") returns OTHER rows.
export function recordIdOf(exec) {
  const rd = runDataOf(exec);
  const nodes = nodesOf(exec);
  const pick = (j) => {
    const q = (j && j.query) || {}, b = (j && j.body) || {};
    for (const v of [q.recordID, q.recordId, q.record_id, q.id, b.recordID, b.recordId, b.record_id, b.id, j && j.id]) if (REC.test(String(v || ''))) return String(v);
    return null;
  };
  const triggers = nodes.filter((n) => /webhook|trigger/i.test(n.type || ''));
  const getters = nodes.filter((n) => /airtable/i.test(n.type || '') && ((n.parameters || {}).operation || 'get') === 'get');
  for (const n of [...triggers, ...getters]) for (const run of (rd[n.name] || [])) for (const j of itemsOf(run)) { const r = pick(j); if (r) return r; }
  return null;
}

// A WordPress post/recipe/definition THIS run created (not media, not posts it merely read).
export function draftOf(exec) {
  const rd = runDataOf(exec);
  let found = null;
  for (const n of nodesOf(exec)) {
    const p = n.parameters || {};
    const creates = (n.type === 'n8n-nodes-base.wordpress' && (p.resource || 'post') === 'post' && (p.operation || 'create') === 'create')
      || (/httpRequest/i.test(n.type || '') && String(p.method || 'GET').toUpperCase() === 'POST'
        && /\/wp-json\/wp\/v2\/(?!media\b)[a-z0-9_-]+\/?(\?.*)?$/i.test(String(p.url || '')));
    if (!creates) continue;
    for (const run of (rd[n.name] || [])) for (const j of itemsOf(run)) {
      if (j.id && j.type && j.type !== 'attachment' && WP_STATUSES.has(j.status) && /^https?:\/\//.test(String(j.link || ''))) found = { node: n.name, id: j.id, type: j.type, status: j.status, link: j.link };
    }
  }
  return found;
}

// Where it failed and why. `hosting` = the website's bot protection answered instead of WordPress
// (checked on every step: a parent workflow records it on its "Call …" step).
export function failureOf(exec) {
  const res = (exec && exec.data && exec.data.resultData) || {};
  const err = res.error || {};
  const node = (err.node && err.node.name) || res.lastNodeExecuted || '';
  let blob = `${err.message || ''} ${err.description || ''}`;
  for (const runs of Object.values(runDataOf(exec))) for (const r of runs || []) if (r && r.error) blob += ' ' + JSON.stringify(r.error).slice(0, 20000);
  const message = String(err.message || '').replace(/\s+/g, ' ').trim();
  return {
    node,
    message,
    hosting: HOSTING_BLOCK_RE.test(blob),
    gateStop: (/gate/i.test(node) && /stop/i.test(node)) || /PUBLISH GATE FAILED/i.test(message),
  };
}

// The Article Writer table the run writes to (its Airtable update step's base + table).
export function airtableTargetOf(exec) {
  const at = nodesOf(exec).filter((n) => /airtable/i.test(n.type || ''));
  const val = (v) => (v && typeof v === 'object' ? v.value : v) || '';
  const pref = at.find((n) => /update|upsert/i.test((n.parameters || {}).operation || '')) || at[0];
  if (!pref) return null;
  const baseId = val(pref.parameters.base), tableId = val(pref.parameters.table);
  return baseId && tableId ? { baseId: String(baseId), tableId: String(tableId) } : null;
}

const short = (s, n = 240) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
export function londonTime(iso) {
  const d = new Date(iso || Date.now());
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// What to write on the row. `fields` = the table's listTables() fields; `row` = the row's fields.
export function planRowUpdate({ failure, draft, row, fields, host, execId, when }) {
  const f = row || {};
  if (failure.gateStop) return { skip: 'the publish gate stopped it on purpose (it writes its own note)' };
  if (String(f.Status || '') !== 'Write Article') return { skip: `the row is on "${f.Status || 'blank'}", not "Write Article"` };
  const has = (n) => (fields || []).some((x) => x.name === n);
  const statusField = (fields || []).find((x) => x.name === 'Status');
  const opt = (name) => !!(statusField && Array.isArray(statusField.options) && statusField.options.some((o) => o.name === name));
  const where = failure.node ? ` at the step "${failure.node}"` : '';
  const why = failure.hosting
    ? `${host || 'the website'}'s hosting (its bot protection) refused the writer${where}`
    : `the writer stopped with an error${where}: ${short(failure.message) || 'no message'}`;
  const out = {};
  let note;
  if (draft) {
    if (has('WordPress URL') && !f['WordPress URL']) out['WordPress URL'] = draft.link;
    if (opt('Article Complete')) out.Status = 'Article Complete';
    note = [`DRAFT CREATED, BUT THE WRITER DIDN'T FINISH (${when})`,
      `The draft is saved in WordPress (${draft.type} #${draft.id}), but then ${why}.`,
      'Check the draft before publishing: the featured image or SEO details may be missing.',
      `n8n run: ${execId}`].join('\n');
  } else if (f['WordPress URL']) {
    if (opt('Article Complete')) out.Status = 'Article Complete';
    note = [`RE-RUN DIDN'T FINISH (${when})`,
      `The new run did not save anything: ${why}. The earlier draft (link above) is unchanged.`,
      'Set Status to "Write Article" if you still want a new version written.',
      `n8n run: ${execId}`].join('\n');
  } else {
    const st = opt('Gate Failed') ? 'Gate Failed' : opt('Not Started') ? 'Not Started' : null;
    if (st) out.Status = st;
    note = failure.hosting
      ? [`NOT PUBLISHED – THE WEBSITE BLOCKED THE WRITER (${when})`,
        `Nothing was saved to WordPress: ${why}.`,
        'What to do: once the hosting lets the n8n writer through again, set Status to "Write Article" to write it again.',
        `n8n run: ${execId}`].join('\n')
      : [`NOT PUBLISHED – THE WRITER STOPPED WITH AN ERROR (${when})`,
        `Nothing was saved to WordPress: ${why}.`,
        'What to do: set Status to "Write Article" to try again. If it fails again, the n8n run below shows the details.',
        `n8n run: ${execId}`].join('\n');
  }
  out['Verification Notes'] = note;
  return { fields: out, needsNotesColumn: !has('Verification Notes') };
}

// ── the sweep (reads n8n, writes Airtable) ─────────────────────────────────
async function n8nGet(cfg, path) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${String(cfg.baseUrl).replace(/\/+$/, '')}/api/v1${path}`, { headers: { 'X-N8N-API-KEY': cfg.apiKey, accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`n8n ${path.split('?')[0]} → HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}
async function airtableFetch(pat, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: 'Bearer ' + pat, 'Content-Type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Airtable HTTP ${res.status}: ${short(JSON.stringify(j.error || j), 160)}`);
  return j;
}
async function loadState() {
  const raw = await db.getAppSecretFresh(STATE_KEY);   // throws on a failed read → the sweep stops
  try { return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
}

// The Sentinel site whose configured Article Writer table this is (base + table must match).
async function tableFor(cache, target) {
  const key = `${target.baseId}/${target.tableId}`;
  if (cache.has(key)) return cache.get(key);
  let hit = null;
  for (const site of await db.listSites()) {
    const cfg = await db.getAirtableConfig(site.id).catch(() => null);
    if (!cfg || cfg.base_id !== target.baseId || !cfg.table_gaps) continue;
    const pat = await db.getAirtablePat(site.id).catch(() => null);
    if (!pat) continue;
    const tbl = (await airtable.listTables(pat, cfg.base_id).catch(() => [])).find((t) => t.id === target.tableId);
    if (tbl && (tbl.id === cfg.table_gaps || tbl.name === cfg.table_gaps)) {
      hit = { site, pat, baseId: cfg.base_id, tableId: tbl.id, fields: tbl.fields || [], host: String(site.url || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') };
      break;
    }
  }
  cache.set(key, hit);
  return hit;
}

let RUNNING = false;
// dryRun: report only. sinceId: re-check runs after this id (does not move the saved position).
// assumeWaiting (dry runs only): plan as if each row were still on "Write Article".
export async function sweep({ dryRun = false, sinceId = null, assumeWaiting = false, limit = 50 } = {}) {
  if (RUNNING) return { skipped: 'a sweep is already running' };
  RUNNING = true;
  try {
    const cfg = await db.getN8nConfig().catch(() => null);
    if (!cfg || !cfg.baseUrl || !cfg.apiKey) return { skipped: 'n8n is not connected' };
    if ((await db.getAppSecret('kill_switch').catch(() => null)) === '1') dryRun = true;
    if (!dryRun) assumeWaiting = false;
    const state = sinceId == null ? await loadState() : {};
    const floor = sinceId != null ? Number(sinceId) : (state.lastId != null ? Number(state.lastId) : null);
    const page = await n8nGet(cfg, `/executions?status=error&limit=${Math.min(Math.max(Number(limit) || 50, 1), 250)}`);
    const all = (page && page.data) || [];
    // Everything fetched counts as seen (even runs older than the first-run window), so a
    // later sweep never reaches back to old failures.
    const maxSeen = all.reduce((m, e) => Math.max(m, Number(e.id) || 0), floor || 0);
    const cutoff = Date.now() - FIRST_RUN_WINDOW_MS;
    const list = all
      .filter((e) => (floor != null ? Number(e.id) > floor : Date.parse(e.stoppedAt || e.startedAt || 0) >= cutoff))
      .sort((a, b) => Number(b.id) - Number(a.id));                 // newest first: one decision per row
    const tables = new Map(), handled = new Set(), results = [];
    for (const e of list) {
      const r = { exec: Number(e.id), workflow: e.workflowId };
      try {
        if (e.mode === 'manual') { results.push({ ...r, skip: 'a manual test run from the n8n editor' }); continue; }
        const ex = await n8nGet(cfg, `/executions/${encodeURIComponent(e.id)}?includeData=true`);
        r.workflow = (ex.workflowData && ex.workflowData.name) || e.workflowId;
        const rec = recordIdOf(ex);
        if (!rec) { results.push({ ...r, skip: 'not writing an Article Writer row' }); continue; }
        r.record = rec;
        if (handled.has(rec)) { results.push({ ...r, skip: 'the row was handled from a newer run' }); continue; }
        handled.add(rec);
        const target = airtableTargetOf(ex);
        const t = target && await tableFor(tables, target);
        if (!t) { results.push({ ...r, skip: "not a site's Article Writer table in Sentinel" }); continue; }
        r.site = t.host;
        const failure = failureOf(ex), draft = draftOf(ex);
        r.failure = { node: failure.node, hosting: failure.hosting, gateStop: failure.gateStop, message: short(failure.message, 140) };
        if (draft) r.draft = `${draft.type} #${draft.id}`;
        const recUrl = `https://api.airtable.com/v0/${t.baseId}/${t.tableId}/${rec}`;
        const row = (await airtableFetch(t.pat, recUrl)).fields || {};
        if (!assumeWaiting) {
          const after = new Date(Date.parse(ex.stoppedAt || e.stoppedAt || Date.now()) + UNTOUCHED_MARGIN_MS).toISOString();
          const qs = new URLSearchParams({ filterByFormula: `AND(RECORD_ID()='${rec}',IS_AFTER(LAST_MODIFIED_TIME(),'${after}'))`, maxRecords: '1' });
          qs.append('fields[]', 'Status');
          const changed = await airtableFetch(t.pat, `https://api.airtable.com/v0/${t.baseId}/${t.tableId}?${qs}`);
          if ((changed.records || []).length) { results.push({ ...r, skip: 'the row was changed after the failure (maybe re-run)' }); continue; }
        }
        const plan = planRowUpdate({ failure, draft, row: assumeWaiting ? { ...row, Status: 'Write Article' } : row, fields: t.fields, host: t.host, execId: e.id, when: londonTime(ex.stoppedAt || e.stoppedAt) });
        if (plan.skip) { results.push({ ...r, skip: plan.skip }); continue; }
        const fields = { ...plan.fields };
        if (dryRun) { results.push({ ...r, wouldWrite: fields }); continue; }
        if (plan.needsNotesColumn) {
          const made = await airtable.ensureField(t.pat, t.baseId, t.tableId, 'Verification Notes', 'multilineText').catch(() => null);
          if (made) t.fields.push({ name: made, type: 'multilineText' });
          else if (fields.Status !== 'Article Complete') { results.push({ ...r, skip: 'could not add a "Verification Notes" column to explain it, so the row was left alone' }); continue; }
          else delete fields['Verification Notes'];
        }
        await airtableFetch(t.pat, recUrl, { method: 'PATCH', body: JSON.stringify({ fields, typecast: false }) });
        results.push({ ...r, wrote: fields });
      } catch (err) { results.push({ ...r, error: short(err && err.message, 200) }); }
    }
    if (!dryRun && sinceId == null) await db.setAppSecret(STATE_KEY, JSON.stringify({ lastId: maxSeen, lastRunAt: new Date().toISOString(), lastWrote: results.filter((x) => x.wrote).length }));
    return { dryRun, checked: list.length, results };
  } finally { RUNNING = false; }
}

export default { sweep, recordIdOf, draftOf, failureOf, airtableTargetOf, planRowUpdate, londonTime };
