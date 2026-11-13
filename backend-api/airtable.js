// ===========================================================================
// Airtable integration — pushes SEMrush keyword gaps, Claude content suggestions,
// and GEO AI-citation results into a user's Airtable base.
//
// AUTH: Personal Access Token (PAT). Airtable deprecated API keys (Feb 2024) and
// recommends PATs for server-side automation. A PAT is scoped (data.records:write
// + schema.bases:read), works immediately server-side, and is revocable — far
// simpler than OAuth for a single-operator automation tool. The PAT is encrypted
// at rest (airtable_secrets table) and decrypted only server-side, like WP creds.
//
// Web API docs: https://airtable.com/developers/web/api/introduction
// ===========================================================================

const API = 'https://api.airtable.com/v0';
const META = 'https://api.airtable.com/v0/meta';

async function at(pat, url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + pat, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && data.error && (data.error.message || data.error.type)) || text.slice(0, 200);
    throw new Error(`Airtable ${res.status}: ${msg}`);
  }
  return data;
}

// Validate a PAT + list the bases it can access (whoami-ish).
export async function listBases(pat) {
  const data = await at(pat, `${META}/bases`);
  return (data.bases || []).map((b) => ({ id: b.id, name: b.name, permissionLevel: b.permissionLevel }));
}

// List tables in a base (so the UI can let the user pick which table to write to).
// Includes singleSelect/multiSelect choices so the embedded grid can render
// proper dropdowns (e.g. the Status field that triggers the n8n workflow).
export async function listTables(pat, baseId) {
  const data = await at(pat, `${META}/bases/${baseId}/tables`);
  return (data.tables || []).map((t) => ({
    id: t.id, name: t.name,
    fields: (t.fields || []).map((f) => ({
      name: f.name, type: f.type,
      options: (f.options && Array.isArray(f.options.choices)) ? f.options.choices.map((c) => ({ name: c.name, color: c.color })) : undefined,
    })),
  }));
}

// Ensure a field exists on a table; create it if missing (needs schema.bases:write).
// Returns the field name to use, or null if it can't be created.
export async function ensureField(pat, baseId, tableId, name, type = 'multilineText') {
  try {
    const data = await at(pat, `${META}/bases/${baseId}/tables/${tableId}/fields`, { method: 'POST', body: { name, type } });
    return data && data.name ? data.name : name;
  } catch (e) { return null; }
}

// ── Embedded grid: read/write individual records ───────────────────────────
export async function listRecords(pat, baseId, table, { pageSize = 50, offset, fields, filterByFormula } = {}) {
  const enc = encodeURIComponent(table);
  const params = new URLSearchParams({ pageSize: String(Math.min(pageSize, 100)) });
  if (offset) params.set('offset', offset);
  if (filterByFormula) params.set('filterByFormula', filterByFormula);
  (fields || []).forEach((f) => params.append('fields[]', f));
  const data = await at(pat, `${API}/${baseId}/${enc}?${params.toString()}`);
  return { records: (data.records || []).map((r) => ({ id: r.id, createdTime: r.createdTime || null, fields: r.fields || {} })), offset: data.offset || null };
}

export async function updateRecord(pat, baseId, table, recordId, fields) {
  const enc = encodeURIComponent(table);
  const data = await at(pat, `${API}/${baseId}/${enc}/${recordId}`, { method: 'PATCH', body: { fields, typecast: true } });
  return { id: data.id, fields: data.fields || {} };
}

export async function createRecord(pat, baseId, table, fields) {
  const enc = encodeURIComponent(table);
  const data = await at(pat, `${API}/${baseId}/${enc}`, { method: 'POST', body: { records: [{ fields }], typecast: true } });
  const r = (data.records || [])[0] || {};
  return { id: r.id, createdTime: r.createdTime || null, fields: r.fields || {} };
}

// Airtable table IDs look like `tbl` + 14 alphanumerics (e.g. tblVTpv8JG5lZRiF2).
// Config columns (e.g. table_gaps) store an ID, not a display name.
const TABLE_ID_RE = /^tbl[A-Za-z0-9]{14}$/;

// Ensure a table exists with the given fields; create it if missing. Returns table.
// Requires the PAT to have schema.bases:write scope. If it lacks that scope, the
// caller should pre-create tables and pass their names.
// `tableName` may be a display NAME or a table ID: the sync 'gaps' fallback passes
// cfg.table_gaps (an ID). Match on id OR name so a configured ID resolves to the
// intended table instead of missing and creating a junk table named after the ID.
export async function ensureTable(pat, baseId, tableName, fields) {
  const key = String(tableName == null ? '' : tableName).trim();
  const tables = await listTables(pat, baseId).catch(() => []);
  const found = tables.find((t) => t.id === key || t.name.toLowerCase() === key.toLowerCase());
  if (found) return found;
  // We were handed a table ID that no longer resolves to any table in the base
  // (stale/deleted config). Do NOT create a junk table literally named after the
  // ID — surface the stale config so rows don't silently land in the wrong place.
  if (TABLE_ID_RE.test(key)) {
    throw new Error(`Airtable: configured table "${key}" no longer exists in this base`);
  }
  const data = await at(pat, `${META}/bases/${baseId}/tables`, {
    method: 'POST',
    body: { name: key, fields },
  });
  return { id: data.id, name: data.name };
}

// Create records in batches of 10 (Airtable's per-request limit).
export async function createRecords(pat, baseId, table, records) {
  const enc = encodeURIComponent(table);
  let pushed = 0;
  for (let i = 0; i < records.length; i += 10) {
    const batch = records.slice(i, i + 10).map((fields) => ({ fields }));
    await at(pat, `${API}/${baseId}/${enc}`, { method: 'POST', body: { records: batch, typecast: true } });
    pushed += batch.length;
  }
  return pushed;
}

// Read every existing value of ONE field (for de-duplication). Paginates.
export async function listFieldValues(pat, baseId, table, fieldName, { max = 8000 } = {}) {
  const enc = encodeURIComponent(table);
  const vals = new Set();
  let offset;
  do {
    const params = new URLSearchParams({ pageSize: '100' });
    params.append('fields[]', fieldName);
    if (offset) params.set('offset', offset);
    const data = await at(pat, `${API}/${baseId}/${enc}?${params.toString()}`);
    for (const r of (data.records || [])) {
      const v = r.fields && r.fields[fieldName];
      if (v != null && String(v).trim()) vals.add(String(v).trim().toLowerCase());
    }
    offset = data.offset;
  } while (offset && vals.size < max);
  return vals;
}

// Push keywords into ONE column of a table — one row per keyword, that field only.
// De-dupes (case-insensitive) against keywords already in the column so we never
// create duplicate rows. Returns { pushed, skipped }.
// `extras` (optional) = { keyword: { fieldName: value } } extra cells per row —
// e.g. an "Internal Links" column so new articles ship with relevant links.
export async function pushKeywords(pat, baseId, table, fieldName, keywords, { extras = null } = {}) {
  const field = fieldName || 'Keyword';
  const clean = [...new Set((keywords || []).map((k) => String(k || '').trim()).filter(Boolean))];
  if (!clean.length) return { pushed: 0, skipped: 0 };
  let existing = new Set();
  try { existing = await listFieldValues(pat, baseId, table, field); } catch (e) { /* if read fails, push anyway */ }
  const fresh = clean.filter((k) => !existing.has(k.toLowerCase()));
  if (!fresh.length) return { pushed: 0, skipped: clean.length };
  const rows = fresh.map((k) => Object.assign({ [field]: k }, (extras && extras[k]) || {}));
  const pushed = await createRecords(pat, baseId, table, rows);
  const withExtras = extras ? fresh.filter((k) => extras[k]).length : 0;
  return { pushed, skipped: clean.length - fresh.length, withExtras };
}

// Push link-building PROSPECTS into an "Outreach" table so n8n can send +
// sequence (mirrors pushKeywords → the article loop). Auto-creates the table if
// the PAT has schema-write; de-dupes by Domain. Returns { pushed, skipped }.
export async function pushProspects(pat, baseId, table, prospects) {
  const tbl = table || 'Outreach';
  const clean = (prospects || []).filter((p) => p && p.domain);
  if (!clean.length) return { pushed: 0, skipped: 0 };
  await ensureTable(pat, baseId, tbl, [
    { name: 'Domain', type: 'singleLineText' },
    { name: 'Contact Email', type: 'email' },
    { name: 'Contact Page', type: 'url' },
    { name: 'Rank', type: 'number', options: { precision: 0 } },
    { name: 'Competitors Linked', type: 'number', options: { precision: 0 } },
    { name: 'Link Value Score', type: 'number', options: { precision: 0 } },
    { name: 'Tactic', type: 'singleLineText' },
    { name: 'Status', type: 'singleSelect', options: { choices: [{ name: 'To review' }, { name: 'Send Outreach' }, { name: 'Sent' }, { name: 'Follow-up 1' }, { name: 'Follow-up 2' }, { name: 'Replied' }, { name: 'Won' }, { name: 'Skip' }] } },
    { name: 'Subject', type: 'singleLineText' },
    { name: 'Email', type: 'multilineText' },
    { name: 'Sent At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
    { name: 'Replied', type: 'checkbox', options: { icon: 'check', color: 'greenBright' } },
    { name: 'Won', type: 'checkbox', options: { icon: 'check', color: 'greenBright' } },
    { name: 'Won URL', type: 'url' },
  ]).catch(() => {});
  let existing = new Set();
  try { existing = await listFieldValues(pat, baseId, tbl, 'Domain'); } catch (e) {}
  const fresh = clean.filter((p) => !existing.has(String(p.domain).trim().toLowerCase()));
  if (!fresh.length) return { pushed: 0, skipped: clean.length };
  const rows = fresh.map((p) => {
    const f = { Domain: p.domain, Tactic: p.tactic || 'competitor_gap', Status: 'To review' };
    if (p.rank != null) f.Rank = p.rank;
    if (p.competitorsLinked != null) f['Competitors Linked'] = p.competitorsLinked;
    if (p.lvs != null) f['Link Value Score'] = p.lvs;
    if (p.contactEmail) f['Contact Email'] = p.contactEmail;
    if (p.contactPage) f['Contact Page'] = p.contactPage;
    if (p.subject) f.Subject = p.subject;
    if (p.body || p.email) f.Email = p.body || p.email;
    return f;
  });
  const pushed = await createRecords(pat, baseId, tbl, rows);
  return { pushed, skipped: clean.length - fresh.length };
}

// ── field schemas for auto-created tables ──────────────────────────────────
export const SCHEMAS = {
  gaps: [
    { name: 'Keyword', type: 'singleLineText' },
    { name: 'Volume', type: 'number', options: { precision: 0 } },
    { name: 'Competitor Position', type: 'number', options: { precision: 0 } },
    { name: 'CPC', type: 'number', options: { precision: 2 } },
    { name: 'Competitor URL', type: 'singleLineText' },
    { name: 'Source', type: 'singleLineText' },
    { name: 'Synced At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
  ],
  content: [
    { name: 'Title', type: 'singleLineText' },
    { name: 'Target Keyword', type: 'singleLineText' },
    { name: 'Format', type: 'singleLineText' },
    { name: 'Cluster', type: 'singleLineText' },
    { name: 'Rationale', type: 'multilineText' },
    { name: 'Synced At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
  ],
  geo: [
    { name: 'Prompt', type: 'multilineText' },
    { name: 'Intent', type: 'singleLineText' },
    { name: 'Cited', type: 'checkbox', options: { icon: 'check', color: 'greenBright' } },
    { name: 'Mentioned', type: 'checkbox', options: { icon: 'check', color: 'yellowBright' } },
    { name: 'AI Cited Domains', type: 'multilineText' },
    { name: 'Synced At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
  ],
  // Competitor share-of-voice (the GEO scan's SECOND result set) — its own table.
  geo_competitors: [
    { name: 'Domain', type: 'singleLineText' },
    { name: 'Is You', type: 'checkbox', options: { icon: 'check', color: 'greenBright' } },
    { name: 'Citations', type: 'number', options: { precision: 0 } },
    { name: 'Share %', type: 'number', options: { precision: 0 } },
    { name: 'Scanned At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
  ],
  // GEO "show up for these" — uncited buyer-intent queries to target next.
  geo_opportunities: [
    { name: 'Query', type: 'multilineText' },
    { name: 'Intent', type: 'singleLineText' },
    { name: 'AI Currently Cites', type: 'multilineText' },
    { name: 'Surfaced At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
  ],
  // Content opportunities = the content backlog a writer works from.
  opportunities: [
    { name: 'Title', type: 'singleLineText' },
    { name: 'Primary Keyword', type: 'singleLineText' },
    { name: 'Cluster', type: 'singleLineText' },
    { name: 'Intent', type: 'singleLineText' },
    { name: 'Format', type: 'singleLineText' },
    { name: 'Total Volume', type: 'number', options: { precision: 0 } },
    { name: 'Keywords', type: 'number', options: { precision: 0 } },
    { name: 'Trend %', type: 'number', options: { precision: 0 } },
    { name: 'Gap', type: 'checkbox', options: { icon: 'check', color: 'redBright' } },
    { name: 'Trending', type: 'checkbox', options: { icon: 'check', color: 'greenBright' } },
    { name: 'From Competitor', type: 'checkbox', options: { icon: 'check', color: 'yellowBright' } },
    { name: 'Priority', type: 'number', options: { precision: 1 } },
    { name: 'Covering URL', type: 'singleLineText' },
    { name: 'Keyword List', type: 'multilineText' },
    { name: 'Brief', type: 'multilineText' },
    { name: 'Sources', type: 'multilineText' },
    { name: 'Status', type: 'singleLineText' },
    { name: 'Synced At', type: 'dateTime', options: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' }, timeZone: 'utc' } },
  ],
};

// ── row mappers: source data → Airtable field objects ──────────────────────
export function mapGaps(gaps, source, now) {
  return (gaps || []).map((g) => ({
    Keyword: g.keyword, Volume: g.volume || 0, 'Competitor Position': g.competitorPos || 0,
    CPC: g.cpc || 0, 'Competitor URL': g.url || '', Source: source || 'SEMrush', 'Synced At': now,
  }));
}
// Gap keywords as WRITER-READY Article Writer rows (Title + Keyword + Content Brief),
// not bare keyword rows whose stat fields get filtered away by the writer's field set.
// This is what "push keyword gaps" should create: a row n8n can actually write from.
export function mapGapBriefs(gaps, briefField, category, market) {
  return (gaps || []).map((g) => {
    if (!g || !g.keyword) return null;
    const kw = String(g.keyword).trim();
    const title = kw.replace(/(^|\s)([a-z])/g, (m, sp, c) => sp + c.toUpperCase());  // word-starts only — \b\w would give "Solicitor'S"
    const lines = [
      `Target keyword: ${kw}` + (g.volume ? ` (~${Number(g.volume).toLocaleString()} searches/mo)` : ''),
      g.competitor ? `Keyword gap vs competitor: ${g.competitor}` + (g.competitorPos ? ` (they rank #${g.competitorPos}` + (g.url ? ` with ${g.url}` : '') + ')' : '') : '',
      g.cpc ? `CPC ~$${Number(g.cpc).toFixed(2)} — commercial value signal` : '',
      '',
      'Write the definitive page for this keyword: match the search intent, answer it better and more completely than the competitor page, and route readers to the relevant service/booking CTA.',
    ].filter((l) => l !== '');
    const row = { Title: title, Keyword: kw, 'Primary Keyword': kw, Category: category || 'Blog' };
    { const toa = typeOfArticleFor(category); if (toa) row['Type of Article'] = toa; }
    Object.assign(row, marketColumns(market));
    const desc = [
      `Target keyword: ${kw}` + (g.volume ? ` (~${Number(g.volume).toLocaleString()} searches/mo)` : ''),
      g.competitor ? `gap vs ${g.competitor}` + (g.competitorPos ? ` (ranks #${g.competitorPos})` : '') : '',
      'Match the search intent and route the reader to the relevant service.',
    ].filter(Boolean).join(' · ');
    row.Description = desc.slice(0, 500);
    if (briefField) row[briefField] = lines.join('\n');
    return row;
  }).filter(Boolean);
}
export function mapContent(suggestions, now) {
  return (suggestions || []).map((s) => ({
    Title: s.title, 'Target Keyword': s.targetKeyword || '', Format: s.format || '',
    Cluster: s.cluster || '', Rationale: s.rationale || '', 'Synced At': now,
  }));
}
export function mapGeo(results, now) {
  return (results || []).filter((r) => !r.error).map((r) => ({
    Prompt: r.prompt, Intent: r.intent || '', Cited: !!r.targetCited, Mentioned: !!r.brandMentioned,
    'AI Cited Domains': (r.citedDomains || []).join(', '), 'Synced At': now,
  }));
}
// Competitor share-of-voice rows (your own domain first, then competitors). Each
// scan is a timestamped snapshot so the table becomes a share-of-voice trend.
export function mapCompetitors(competitors, target, now) {
  const rows = [];
  if (target && target.domain) rows.push({ Domain: target.domain, 'Is You': true, Citations: Number(target.cited) || 0, 'Share %': Number(target.share) || 0, 'Scanned At': now });
  for (const c of (competitors || [])) {
    if (c && c.domain) rows.push({ Domain: c.domain, 'Is You': false, Citations: Number(c.cited) || 0, 'Share %': Number(c.share) || 0, 'Scanned At': now });
  }
  return rows;
}
// GEO opportunities = uncited prompts from a scan (the "show up for these" list).
export function mapGeoOpportunities(opps, now) {
  return (opps || []).filter((r) => r && r.prompt && !r.error).map((r) => ({
    Query: r.prompt, Intent: r.intent || '',
    'AI Currently Cites': (r.citedDomains || []).join(', '), 'Surfaced At': now,
  }));
}
export function mapOpportunities(clusters, now) {
  return (clusters || []).map((c) => ({
    Title: c.suggestedTitle || c.label, 'Primary Keyword': c.primaryKeyword || '', Cluster: c.label || '',
    Intent: c.intent || '', Format: c.format || '', 'Total Volume': c.totalVolume || 0,
    Keywords: c.keywordCount || 0, 'Trend %': c.avgTrend || 0, Gap: !!c.isGap, Trending: !!c.trending,
    'From Competitor': !!c.fromCompetitor, Priority: c.score || 0, 'Covering URL': c.coveringUrl || '',
    'Keyword List': (c.keywords || []).map((k) => `${k.keyword} (${k.volume})`).join('\n'),
    Brief: briefToText(c.brief), Sources: (c.briefSources || []).map((s) => s.url).join('\n'),
    Status: 'To Do', 'Synced At': now,
  }));
}
// Map a dashboard content brief (+ its source cluster) into ONE row for the
// EXISTING "Article Writer" table — the table the n8n article workflow watches.
// This is Karim's ask: push the full plan (not a bare keyword) into the one
// existing flow so generation has the dashboard's context. We populate the
// content fields only; the workflow-control Status is left for the user to flip
// to "Write Article" (the existing trigger) so a button click never auto-fires
// generation/publish. `briefField` = the long-text column for the full plan
// ('Content Brief' if it exists/was created, else folded into Description).
// `fieldSet` (optional) = Set of field names that exist on the target table;
// when given, the row is filtered to known fields so a differing per-site schema
// can never cause an UNKNOWN_FIELD_NAME error.
// Map a friendly content-type to the EXACT Category value the GoodFor n8n master
// Switch routes on (Blog inline / Recipes → Recipe sub / Ingredient Definitions →
// Definition sub). Anything unknown → 'Blog' (the safe default branch). This is what
// lets the dashboard create a Recipe or Definition, not only a Blog.
// A brief's own header lines — "Content Type: Recipe", "**Market:** United States (en-us)",
// "Type of article — Ingredient Definition". Markdown-tolerant; first match of each wins.
export function briefTypeAndMarket(text) {
  const out = { contentType: '', market: '' };
  for (const raw of String(text || '').split(/\r?\n/).slice(0, 120)) {
    const line = raw.replace(/[*_`#>|]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[-•]\s*/, '');
    let m;
    if (!out.contentType && (m = line.match(/^(?:content|article|page|post)\s*type\s*[:\-–—]\s*(.+)$|^type\s+of\s+(?:article|content|post)\s*[:\-–—]\s*(.+)$/i))) out.contentType = (m[1] || m[2]).trim();
    else if (!out.market && (m = line.match(/^(?:target\s+)?(?:market|jurisdiction|country|locale)\s*[:\-–—]\s*(.+)$/i))) out.market = m[1].trim();
  }
  return out;
}

export function normalizeCategory(type) {
  const t = String(type || '').toLowerCase().trim();
  if (/recipe/.test(t)) return 'Recipes';
  // Go Legal AI content types. Match the specific legal_* values FIRST, before the
  // generic /definition/ rule below (else "legal_definition" would route to the
  // GoodFor "Ingredient Definitions" branch). Underscore/space/hyphen all accepted.
  if (/smart[\s_-]?template/.test(t)) return 'Smart Template';
  if (/legal[\s_-]?pathway|pathway/.test(t)) return 'Legal Pathway';
  if (/legal[\s_-]?definition/.test(t)) return 'Legal Definition';
  // Law-firm / service sites: competitors publish case studies + expertise/service pages too.
  if (/case[\s_-]?stud/.test(t)) return 'Case Study';
  if (/expertise|practice[\s_-]?area|service[\s_-]?page/.test(t)) return 'Expertise Page';
  if (/definition|ingredient|glossary|term/.test(t)) return 'Ingredient Definitions';
  if (/how[\s_-]?to/.test(t)) return 'How To Guide';
  return 'Blog';
}

// The go-legal.ai multilingual n8n writer reads the content type from a
// "Type of Article" field (NOT "Category") and maps it to a WordPress post type
// (posts / how-to-guide / legal-pathway / glossary / product). Map our normalized
// Category → that writer's canonical "Type of Article" label so the picked type
// actually routes. Returns null for types the go-legal.ai writer doesn't define
// (e.g. GoodFor's Recipes/Ingredient Definitions) so we don't write a stray value;
// the field is field-set-filtered, so it only ever lands where the column exists.
const TYPE_OF_ARTICLE = {
  'Blog': 'Blog Post',
  'Smart Template': 'Smart Template',
  'Legal Pathway': 'Legal Pathway',
  'Legal Definition': 'Legal Definition',
  'How To Guide': 'How-to Guide',
};
export function typeOfArticleFor(category) { return TYPE_OF_ARTICLE[category] || null; }

// Land a value on the option that ALREADY exists in a single-select, ignoring case, spacing/
// punctuation and a trailing plural "s". go-legal.ai's n8n master routes on the EXACT Category
// option ("Legal Definitions", "How to Guide"); writing our "Legal Definition" / "How To Guide"
// (typecast) would add a near-duplicate option the master doesn't know, so it fell through to the
// Blog writer instead of the definition / how-to flows. No match (or no options) → unchanged.
export function canonicalChoice(value, choices) {
  const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/s$/, '');
  const k = key(value);
  if (!k || !Array.isArray(choices)) return value;
  const hit = choices.find((c) => key(c && c.name) === k);
  return hit ? hit.name : value;
}
// A value for a column that might be a single-select: one of its options (canonical match), or
// null when none matches, so the caller DROPS it. Writes use typecast, which would otherwise
// invent a new option, or fail the whole push when the token can't edit the schema. A text
// column (no options) takes the value as-is. `field` = a listTables() field ({name,type,options}).
export function fitChoice(value, field) {
  if (value == null || String(value).trim() === '') return null;
  const choices = field && Array.isArray(field.options) ? field.options : null;
  if (!choices) return value;
  const hit = canonicalChoice(value, choices);
  return choices.some((c) => c && c.name === hit) ? hit : null;
}
// The market columns on every writer row. Jurisdiction + Language: go-legal.ai's writers read
// these. Target Market: GoodFor's writers key language, spelling, units, regulators and store
// links off it (one of the 50 options in market.js TARGET_MARKETS; marketFor() sets it).
// Callers filter by the table's own fields, so a table without one of these columns just
// doesn't get it.
export function marketColumns(market) {
  if (!market || !market.country) return {};
  const cols = { Jurisdiction: market.country, Language: market.language || 'English' };
  if (market.targetMarket) cols['Target Market'] = market.targetMarket;
  return cols;
}

export function mapArticleBrief(cluster, brief, briefField, fieldSet, category, market) {
  const c = cluster || {};
  const b = (brief && typeof brief === 'object') ? brief : {};
  // A site's own brief schema can nest these (Fast ILA: titles_meta.h1Primary / meta_description,
  // serp_competitor_analysis.outrank_angle) — without the fallback the Title was the raw keyword.
  const h1 = b.title || pickBriefString(b, /^(h1|h1_?primary|primary_?h1|h1_?title)$/i);
  const metaDesc = b.metaDescription || pickBriefString(b, /^meta_?description$/i);
  const angle = b.angle || pickBriefString(b, /^outrank_?angle$/i);
  const title = h1 || c.suggestedTitle || c.label || c.primaryKeyword || c.keyword || '';
  const keyword = c.primaryKeyword || c.keyword || b.title || title;
  if (!title && !keyword) return null;
  // Prefer the full generated brief; otherwise fall back to the cluster's own
  // detail (keywords, cluster, intent, format, volume — the "content opportunity"
  // data) so Content Brief is never empty and the writer always gets context.
  let planText = briefToText(b);
  if (!planText) planText = clusterBriefText(c);
  const row = {
    Title: title,
    Keyword: keyword,
    'Primary Keyword': c.primaryKeyword || keyword,
    Category: category || 'Blog',  // drives the n8n Category switch (Blog/Recipes/Ingredient Definitions)
  };
  // Jurisdiction + Language + Target Market so the writer produces the article for the right market.
  Object.assign(row, marketColumns(market));
  // Content type in the field the go-legal.ai multilingual writer reads ("Type of Article").
  { const toa = typeOfArticleFor(category); if (toa) row['Type of Article'] = toa; }
  if (angle) row['Goal of Article'] = angle;
  // Description: the generated meta when we have one, else a synthesised summary — never blank.
  row.Description = metaDesc || summaryFor(c, title);
  if (!row.Description) delete row.Description;
  if (planText) {
    if (briefField && briefField !== 'Description') row[briefField] = planText;
    else row.Description = (row.Description ? row.Description + '\n\n' : '') + planText;
  }
  if (fieldSet && fieldSet.size) {
    for (const k of Object.keys(row)) if (!fieldSet.has(k)) delete row[k];
  }
  return Object.keys(row).length ? row : null;
}
// Every pushed row must carry a Description — the n8n writers read it (SERPs/Writing/KWs
// agent + Preliminary Plan) and an empty one starves them of context. When no AI brief with
// a metaDescription exists (PAA questions, keyword gaps, plain clusters), synthesise a real
// one-line summary from what we DO know, rather than leaving the cell blank.
function summaryFor(c, title) {
  const o = c || {};
  // A People-Also-Ask row carries Google's own answer snippet — the best possible summary.
  if (o.answer) return String(o.answer).replace(/\s+/g, ' ').trim().slice(0, 400);
  const kw = o.primaryKeyword || o.keyword || '';
  const bits = [];
  if (kw) bits.push(`Target keyword: ${kw}`);
  if (o.intent) bits.push(`${o.intent} intent`);
  if (o.format) bits.push(String(o.format));
  if (o.totalVolume) bits.push(`~${Number(o.totalVolume).toLocaleString()} searches/mo`);
  const kws = (o.keywords || []).map((k) => (typeof k === 'string' ? k : k && k.keyword)).filter(Boolean).filter((k) => k.toLowerCase() !== String(kw).toLowerCase()).slice(0, 4);
  const head = title ? `${title}. ` : '';
  const meta = bits.length ? bits.join(' · ') + '. ' : '';
  const also = kws.length ? `Also covers: ${kws.join(', ')}.` : '';
  const out = (head + meta + also).trim();
  return out.length > 12 ? out.slice(0, 500) : '';
}

// Flatten a structured brief object into readable text for Airtable.
function briefToText(b) {
  if (!b) return '';
  if (typeof b === 'string') return b;
  const lines = [];
  // The operator's own brief (e.g. what Karim refined in the AI chat) FIRST and VERBATIM — the
  // researched structure below grounds it; it never replaces it.
  if (b.operatorNotes && String(b.operatorNotes).trim()) {
    lines.push("=== OPERATOR'S BRIEF (authoritative — keep its angle, structure and specifics) ===");
    lines.push(String(b.operatorNotes).trim());
    lines.push("=== END OF OPERATOR'S BRIEF — researched and verified detail follows ===\n");
  }
  if (b.angle) lines.push('ANGLE: ' + b.angle);
  if (b.metaDescription) lines.push('META: ' + b.metaDescription);
  // Case-law brief: the judgment-based structure the writer must follow.
  const cl = b.caseLaw;
  if (cl && typeof cl === 'object') {
    lines.push('\n=== CASE ===');
    if (cl.caseName) lines.push('Case: ' + cl.caseName + (cl.neutralCitation ? ' ' + cl.neutralCitation : ''));
    if (cl.court || cl.date) lines.push([cl.court, cl.date].filter(Boolean).join(' · '));
    if (cl.judges) lines.push('Judge(s): ' + cl.judges);
    if (cl.background) lines.push('\nBACKGROUND:\n' + cl.background);
    if (Array.isArray(cl.issues) && cl.issues.length) { lines.push('\nISSUES:'); cl.issues.forEach((i) => lines.push('• ' + i)); }
    if (cl.decision) lines.push('\nDECISION:\n' + cl.decision);
    if (cl.reasoning) lines.push('\nREASONING:\n' + cl.reasoning);
    if (Array.isArray(cl.impact) && cl.impact.length) { lines.push('\nIMPACT ON STAKEHOLDERS:'); cl.impact.forEach((x) => lines.push('• ' + (x.stakeholder ? x.stakeholder + ': ' : '') + (x.effect || x))); }
  }
  // Tolerant of a site's own brief schema (outline items with extra fields, question/answer FAQs,
  // claim-style facts): the standard shapes print exactly as before, anything extra is kept.
  if (Array.isArray(b.outline)) {
    lines.push('\nOUTLINE:');
    b.outline.forEach((o) => {
      if (!o || typeof o !== 'object') { if (o) lines.push('• ' + o); return; }
      lines.push('• ' + (o.h2 || o.heading || o.title || ''));
      (Array.isArray(o.points) ? o.points : []).forEach((p) => lines.push('   - ' + (p && typeof p === 'object' ? flatLine(p) : p)));
      const rest = Object.fromEntries(Object.entries(o).filter(([k]) => !['h2', 'heading', 'title', 'points'].includes(k)));
      renderBriefValue(rest, '   ', lines, 1);
    });
  }
  if (Array.isArray(b.keyFacts) && b.keyFacts.length) { lines.push('\nKEY FACTS:'); b.keyFacts.forEach((f) => lines.push(f && typeof f === 'object' ? (f.fact ? `• ${f.fact} [${f.source}]` : '• ' + flatLine(f)) : '• ' + f)); }
  if (Array.isArray(b.faqs) && b.faqs.length) {
    lines.push('\nFAQ:');
    b.faqs.forEach((f) => {
      if (!f || typeof f !== 'object') { lines.push(String(f)); return; }
      // A site schema may give "answer guidance" instead of an answer — keep whatever it gave.
      const a = f.a || f.answer || flatLine(Object.fromEntries(Object.entries(f).filter(([k]) => !['q', 'question', 'query'].includes(k))));
      lines.push(`Q: ${f.q || f.question || f.query || ''}\nA: ${a}`);
    });
  }
  if (Array.isArray(b.internalLinks) && b.internalLinks.length) {
    lines.push('\nINTERNAL LINKS (link to these existing pages):');
    b.internalLinks.forEach((l) => {
      if (typeof l === 'string') lines.push('• ' + l);
      else if (l && (l.url || l.to || l.title || l.anchor)) {
        // The URL may sit under a site schema's own name ("target_url", "href"…).
        const u = l.url || l.to || l.target_url || l.targetUrl || l.href || l.link || Object.values(l).find((v) => typeof v === 'string' && /^(https?:\/\/|\/)\S*$/.test(v)) || '';
        lines.push('• ' + (l.anchor || l.title || l.from || '') + (u ? ' → ' + u : '') + (l.reason ? ' — ' + l.reason : (l.placement ? ' — ' + l.placement : '')));
      }
    });
  }
  // Citations the writer MUST use exactly (and only these). Presented CLEANLY — no per-item
  // "unverified/misstated" marks: the citation verifier has a high false-negative rate on
  // well-known statutes (it flagged Insolvency Act 1986 s265 as "unverified"), and showing the
  // writer a scary mark made it either hedge ("could not be verified") or DROP real, load-bearing
  // law → thin/confusing articles. Verification stays an INTERNAL push-gate signal, not writer text.
  if (Array.isArray(b.citations) && b.citations.length) {
    lines.push('\nCITATIONS (use ONLY these, exactly as written — do not add any case or statute that is not in this list):');
    b.citations.forEach((c) => {
      const label = [c.name, c.citation || c.section].filter(Boolean).join(' ');
      lines.push('• ' + label + (c.proposition ? ' — ' + c.proposition : '') + (c.sourceUrl ? ' [' + c.sourceUrl + ']' : ''));
    });
  }
  // Points we could NOT verify: a WRITER INSTRUCTION, never article content. The old wording
  // ("omit OR clearly caveat") let the writer publish a hedge section ("statutes... were not
  // confirmed in the verified sources") — exactly what Karim flagged. Now: omit silently, and
  // never write that anything is unverified. No echo-able "could not be verified" phrasing here.
  if (Array.isArray(b.unverifiedClaims) && b.unverifiedClaims.length) {
    lines.push('\nWRITER INSTRUCTION — DO NOT WRITE ABOUT THE FOLLOWING AT ALL. Leave them out of the article entirely; never write a section, sentence, caveat or note saying anything was "unverified", "not confirmed", "could not be verified" or "not found in sources". Simply omit:');
    b.unverifiedClaims.forEach((u) => lines.push('• ' + u));
  }
  // NOTE: the verification status/summary is an INTERNAL QA signal (used by the push gate) and is
  // deliberately NOT written into the brief the writer receives — its summary text contains the
  // literal phrase "could not be verified", which the writer was echoing into the published page.
  // Any OTHER section a site's own brief prompt asked for (e.g. Fast ILA's snapshot, SERP gaps,
  // compliance flags, CTA): printed generically so a custom schema never silently loses content.
  // Internal fields (sources list, verification, the operator's brief, "_" keys) are never printed.
  for (const [k, v] of Object.entries(b)) {
    if (BRIEF_HANDLED.has(k) || k.startsWith('_')) continue;
    if (v == null || v === '' || (typeof v === 'object' && !Object.keys(v).length)) continue;
    if (['outline', 'keyFacts', 'faqs', 'internalLinks', 'citations', 'unverifiedClaims'].includes(k) && Array.isArray(v)) continue;   // printed above
    if (typeof v !== 'object') { lines.push(`\n${briefLabel(k)}: ${v}`); continue; }
    lines.push(`\n${briefLabel(k)}:`);
    renderBriefValue(v, '', lines, 0);
  }
  if (b.wordCount) lines.push('\nTarget length: ~' + b.wordCount + ' words');
  // A site's brief prompt names its inputs as {{APPROVED_FACTS}}-style placeholders, which the
  // model then cites as if they were sources ("[{{APPROVED_FACTS}}]") — write them as plain words.
  return lines.join('\n').replace(/\{\{\s*([A-Z][A-Z0-9_]*)\s*\}\}/g, (m, name) => name.toLowerCase().replace(/_/g, ' '));
}
// First non-empty string under a key matching `re`, searched breadth-first up to 2 levels deep
// (a site schema may nest the H1 / meta description / angle inside its own sections).
function pickBriefString(b, re) {
  let level = [b];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = [];
    for (const o of level) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
      for (const [k, v] of Object.entries(o)) {
        if (re.test(k) && typeof v === 'string' && v.trim()) return v.trim();
        if (v && typeof v === 'object' && !Array.isArray(v)) next.push(v);
      }
    }
    level = next;
  }
  return '';
}
// Keys briefToText prints explicitly (or must never print) — the generic pass skips them.
const BRIEF_HANDLED = new Set(['title', 'metaDescription', 'intent', 'format', 'angle', 'caseLaw', 'wordCount', 'operatorNotes', 'sources', 'verification', 'error']);
const briefLabel = (k) => String(k).replace(/^\d+[\s._-]*/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toUpperCase();
// One line for a flat object: "claim: … | source: … | date: …".
function flatLine(o) {
  return Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${briefLabel(k).toLowerCase()}: ${v && typeof v === 'object' ? JSON.stringify(v) : v}`).join(' | ');
}
// Readable nested bullets for an arbitrary brief section (depth-capped).
function renderBriefValue(v, pad, out, depth) {
  if (v == null || v === '' || depth > 6) return;
  if (typeof v !== 'object') { out.push(pad + v); return; }
  if (Array.isArray(v)) {
    for (const it of v) {
      if (it == null || it === '') continue;
      if (typeof it !== 'object') { out.push(pad + '• ' + it); continue; }
      if (Array.isArray(it)) { renderBriefValue(it, pad + '   ', out, depth + 1); continue; }
      const flat = Object.entries(it).filter(([, x]) => x == null || typeof x !== 'object');
      const nested = Object.entries(it).filter(([, x]) => x != null && typeof x === 'object');
      out.push(pad + '• ' + flatLine(Object.fromEntries(flat)));
      for (const [k, x] of nested) { out.push(`${pad}   ${briefLabel(k).toLowerCase()}:`); renderBriefValue(x, pad + '      ', out, depth + 1); }
    }
    return;
  }
  for (const [k, x] of Object.entries(v)) {
    if (x == null || x === '' || (typeof x === 'object' && !Object.keys(x).length)) continue;
    if (typeof x !== 'object') out.push(`${pad}${briefLabel(k).toLowerCase()}: ${x}`);
    else { out.push(`${pad}${briefLabel(k).toLowerCase()}:`); renderBriefValue(x, pad + '   ', out, depth + 1); }
  }
}
// Build a Content Brief from a keyword cluster when no full brief was generated —
// captures the same detail the old "Content Opportunities" table held (cluster,
// format, intent, volume, the keyword list, gap/coverage) so the writer has real
// context to target, not just a title.
function clusterBriefText(c) {
  if (!c || typeof c !== 'object') return '';
  const lines = [];
  const meta = [];
  if (c.label) meta.push('Cluster: ' + c.label);
  if (c.primaryKeyword) meta.push('Primary keyword: ' + c.primaryKeyword);
  if (c.format) meta.push('Format: ' + c.format);
  if (c.intent) meta.push('Intent: ' + c.intent);
  if (c.totalVolume) meta.push('~' + Number(c.totalVolume).toLocaleString() + ' searches/mo');
  if (meta.length) lines.push(meta.join(' · '));
  const kws = Array.isArray(c.keywords) ? c.keywords : [];
  if (kws.length) {
    lines.push('\nTARGET KEYWORDS (cover these):');
    kws.forEach((k) => {
      if (k && typeof k === 'object') lines.push('• ' + (k.keyword || '') + (k.volume != null ? ' (' + Number(k.volume).toLocaleString() + ')' : '') + (k.position != null ? ' — currently #' + Math.round(k.position) : ''));
      else if (k) lines.push('• ' + k);
    });
  }
  if (c.isGap) lines.push('\n(Content gap — no page covers this yet.)');
  else if (c.coveringUrl) lines.push('\n(Currently covered by ' + c.coveringUrl + ' — expand/refresh rather than duplicate.)');
  return lines.join('\n').trim();
}

export default { listBases, listTables, ensureTable, ensureField, createRecords, listRecords, updateRecord, createRecord, listFieldValues, pushKeywords, SCHEMAS, mapGaps, mapContent, mapGeo, mapCompetitors, mapGeoOpportunities, mapOpportunities, mapArticleBrief, mapGapBriefs, normalizeCategory };
