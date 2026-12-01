// ===========================================================================
// Claude API client — generates the actual SEO/accessibility content the agent
// proposes (meta descriptions, title rewrites, alt text, etc.). Uses the key
// from env (locally) or the Supabase secret (in edge functions). Generic: the
// page context is passed in, nothing is site-specific.
//
// Model: Claude Sonnet — strong quality/latency balance for short structured
// content generation. Prompt caching applied to the shared system prompt.
// ===========================================================================
import { config } from 'dotenv';
// override:true because some hosted environments inject an EMPTY ANTHROPIC_API_KEY
// into process.env, which dotenv won't replace without override.
config({ override: true });
import { limiters, breakers } from './infra.js';

const API = 'https://api.anthropic.com/v1/messages';
// Claude Sonnet 4.5 (claude-sonnet-4-5-20250929, once the documented CLAUDE_MODEL value) was
// retired by Anthropic on 2026-11-30 and now returns 404, so an env var still naming it is ignored.
const ENV_MODEL = process.env.CLAUDE_MODEL;
export const MODEL = ENV_MODEL && !/^claude-sonnet-4-5/.test(ENV_MODEL) ? ENV_MODEL : 'claude-sonnet-5-5';

// Request fields that depend on the model. Every call in this app was written for Sonnet 4.5,
// which did not think before answering, so max_tokens is sized for the answer alone. Sonnet 5.5
// thinks unless told not to ('between_tools' = no extended thinking), and models from Opus 4.7 on
// reject a temperature (400); the older models still offered in Admin keep theirs. On Sonnet 5.5 a
// safety decline is retried on another model inside the same call (server-side fallback, beta).
export function modelFields(model, temperature) {
  const f = {};
  if (temperature != null && /^claude-(sonnet-4|haiku-4|opus-4-[56])/.test(model)) f.temperature = temperature;
  if (model === 'claude-sonnet-5-5') {
    f.thinking = { type: 'between_tools' };
    f.output_config = { effort: 'high' };
    f.fallbacks = 'default';
  }
  return f;
}
export function anthropicHeaders(model) {
  const h = { 'x-api-key': key(), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  if (model === 'claude-sonnet-5-5') h['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  return h;
}

// Allow an explicit key (e.g. fetched from a Supabase secret in edge fns).
let RUNTIME_KEY = null;
export function setClaudeKey(k) { RUNTIME_KEY = k || null; }

function key() {
  const k = RUNTIME_KEY || process.env.ANTHROPIC_API_KEY;
  if (!k) throw new Error('ANTHROPIC_API_KEY not set');
  return k;
}

// Resilient Anthropic POST: bounded by a timeout (a stuck upstream otherwise
// hangs the request until a proxy kills it) and retried on the transient statuses
// Anthropic returns under load (429 rate-limit, 529 overloaded, 5xx). This is why
// the weekly briefing and other one-shot generations occasionally failed.
// Concurrency-capped (so a mass batch of generations queues instead of
// 429-storming Anthropic) and circuit-broken (fail fast when Anthropic is down).
function anthropicPost(payload, opts = {}) {
  return limiters.anthropic.run(() => breakers.anthropic.run(() => _anthropicPost(payload, opts)));
}
// timeoutMs bounds a single attempt; deadlineMs bounds ALL attempts+backoff
// together. Both sit under the platform's ~100s edge response cap: a single
// request can no longer stack retries into a ~270s run (old worst case: 3×90s +
// backoff) that kept burning an Anthropic slot + budget long after the edge had
// 504'd and the user retried. 60s/attempt covers virtually every structured-content
// generation while still leaving room for one shorter retry inside the 95s deadline.
async function _anthropicPost(payload, { timeoutMs = 60000, retries = 2, deadlineMs = 95000 } = {}) {
  const TRANSIENT = new Set([429, 500, 502, 503, 529]);
  const startedAt = Date.now();
  const budgetLeft = () => deadlineMs - (Date.now() - startedAt);
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0 && budgetLeft() < 6000) break;   // not enough edge budget left for a real retry
    const attemptMs = Math.max(4000, Math.min(timeoutMs, budgetLeft()));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), attemptMs);
    try {
      const res = await fetch(API, {
        method: 'POST',
        headers: anthropicHeaders(payload.model),
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (TRANSIENT.has(res.status)) {
        if (attempt < retries && budgetLeft() > 6000) {
          await new Promise((r) => setTimeout(r, 700 * Math.pow(2, attempt)));
          continue;
        }
        // Retries/budget exhausted on an overloaded/rate-limit status: THROW (don't
        // return the Response) so breakers.anthropic records the failure and can open
        // ("fail fast when Anthropic is down"). Returning a resolved value reset the breaker.
        const data = await res.json().catch(() => ({}));
        throw Object.assign(new Error(`Claude ${res.status}: ${data.error?.message || 'overloaded / rate-limited'}`), { status: res.status, transient: true });
      }
      return res;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e && TRANSIENT.has(e.status)) throw e;   // final transient error from above — propagate to the breaker
      if (attempt < retries && budgetLeft() > 6000) { await new Promise((r) => setTimeout(r, 700 * Math.pow(2, attempt))); continue; }
      throw new Error(e.name === 'AbortError' ? `Claude request timed out after ${Math.round(attemptMs / 1000)}s — please retry` : e.message);
    }
  }
  throw lastErr || new Error('Claude request failed');
}

// Low-level call. Returns the assistant text. `promptKey` lets per-prompt admin
// model/temperature overrides apply; explicit model/temperature still win.
// timeoutMs/deadlineMs: callers running OUTSIDE a request (background jobs) can raise the
// per-attempt and total budgets — the defaults are sized for the ~100s edge cap, which does
// not apply there. A big clustering generation was failing at a 34s retry sliver otherwise.
export async function complete({ system, messages, maxTokens = 1024, temperature, model, promptKey, timeoutMs, deadlineMs }) {
  const m = model || (promptKey ? modelFor(promptKey) : null) || MODEL;
  const t = temperature != null ? temperature : (promptKey && tempFor(promptKey) != null ? tempFor(promptKey) : 0.3);
  const budget = {};
  if (timeoutMs) budget.timeoutMs = timeoutMs;
  if (deadlineMs) budget.deadlineMs = deadlineMs;
  const res = await anthropicPost({ model: m, max_tokens: maxTokens, ...modelFields(m, t), system, messages }, budget);
  const data = await res.json();
  if (!res.ok) throw new Error(`Claude ${res.status}: ${data.error?.message || JSON.stringify(data).slice(0, 200)}`);
  if (data.stop_reason === 'refusal') throw new Error(`Claude declined this request${data.stop_details?.category ? ` (${data.stop_details.category})` : ''}`);
  return (data.content || []).map((b) => b.text || '').join('').trim();
}

// System prompts are sourced from the editable registry (admin panel → Supabase).
// SYSTEM() is the shared content-rules block, cached.
import { P, modelFor, tempFor, geoFor } from './prompts.js';
// siteId (optional) → use that site's per-site prompt override when one is set.
// geoBlock = the site's niche/context (geo_context), prepended as a CACHED system
// block so every site-scoped call is niche-aware. Cached → cheap on repeat within a
// site's batch. Empty array when the site has no geo_context (no-op).
const geoBlock = (siteId) => {
  const g = geoFor(siteId);
  return g ? [{ type: 'text', text: `=== THIS SITE'S NICHE & CONTEXT (author strictly for this site; do NOT drift to generic/national topics) ===\n${g}`, cache_control: { type: 'ephemeral' } }] : [];
};
const SYSTEM = (siteId) => [...geoBlock(siteId), { type: 'text', text: P('content.rules', siteId), cache_control: { type: 'ephemeral' } }];
const sys = (key, siteId) => [...geoBlock(siteId), { type: 'text', text: P(key, siteId) }];

// ---- task helpers ---------------------------------------------------------

// Meta description: 140–160 chars, compelling, keyword-aware.
export async function metaDescription({ url, title, headings, excerpt, siteId }) {
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 200,
    messages: [{
      role: 'user',
      content: `Write a meta description (140–160 characters, single line) for this page.
URL: ${url}
Title: ${title || '(none)'}
Key headings: ${(headings || []).slice(0, 6).join(' | ') || '(none)'}
Excerpt: ${(excerpt || '').slice(0, 500)}

Output only the meta description text.`,
    }],
  });
  return txt.replace(/^["']|["']$/g, '').slice(0, 165);
}

// Title rewrite: <= 60 chars, keyword front-loaded, keeps brand.
export async function titleRewrite({ url, currentTitle, brand, siteId }) {
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 120,
    messages: [{
      role: 'user',
      content: `Rewrite this page title to be <= 60 characters, keyword front-loaded, compelling for search.
${brand ? 'Keep the brand "' + brand + '" if it fits.' : ''}
URL: ${url}
Current title: ${currentTitle}

Output only the new title.`,
    }],
  });
  return txt.replace(/^["']|["']$/g, '').slice(0, 65);
}

// Turn a short gap keyword into a real, publishable ARTICLE title (not a bare keyword).
// Grounded in the site's niche (geo_context via SYSTEM). Optional feedback lets the user
// steer a regeneration ("more specific", "mention directors", "less clickbait").
export async function gapTitle({ keyword, angle, current, feedback, siteId }) {
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 160, temperature: 0.8,
    messages: [{
      role: 'user',
      content: `Propose ONE compelling, specific, SEO-strong blog ARTICLE title for this site, targeting the keyword below. It must read as a genuine article this business would publish — useful and specific, never a bare keyword or a one-word heading. British English. 55-70 characters is ideal.
KEYWORD: ${keyword}${angle ? `\nANGLE: ${angle}` : ''}${current ? `\nCURRENT TITLE: ${current}` : ''}${feedback ? `\n\nThe user reviewed the current title and asks you to change it: "${feedback}" — honour this exactly.` : ''}

Return ONLY the title text — no quotes, no numbering, no commentary.`,
    }],
  });
  return String(txt || '').replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

// Alt text for an image, from its filename + surrounding context.
export async function altText({ filename, context, pageTitle, siteId }) {
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 120,
    messages: [{
      role: 'user',
      content: `Write concise, descriptive alt text (<= 125 chars) for an image.
Filename: ${filename}
Page: ${pageTitle || ''}
Nearby text: ${(context || '').slice(0, 300)}

Describe what the image likely shows. Output only the alt text.`,
    }],
  });
  return txt.replace(/^["']|["']$/g, '').slice(0, 125);
}

// Content intelligence: analyze a site's existing content (titles/URLs/topics)
// and return content gaps, new-content suggestions, and keyword clusters.
// Returns structured JSON the UI renders. Generic across niches.
export async function contentIntelligence({ siteName, niche, titles, sampleHeadings, siteId, market }) {
  const list = (titles || []).slice(0, 90).map((t, i) => `${i + 1}. ${t}`).join('\n');
  const country = (market && market.country) || 'United Kingdom';
  const scope = (market && market.scope) ? market.scope + '\n\n' : '';
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 6000,
    messages: [{
      role: 'user',
      content: `${scope}You are an SEO content strategist. TARGET MARKET: ${country}. Analyze the site's existing content and return a JSON object.
Site: ${siteName || ''}${niche ? ' — niche: ' + niche : ''}

Existing page titles (what's ALREADY covered):
${list || '(none provided)'}

Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "clusters": [
    { "name": "topic cluster name", "theme": "what unifies it", "pageCount": <int est. from titles>, "keywords": ["kw1","kw2","kw3","kw4"], "strength": "strong|moderate|thin" }
  ],
  "keywordClusters": [
    { "primaryKeyword": "head keyword for a NEW content cluster to create", "intent": "informational|commercial|transactional", "keywords": ["8-10 related search queries — each a UNIQUE angle/sub-topic of the primary, not a synonym"], "angles": ["2-3 distinct article titles attacking this cluster from different viewpoints"] }
  ],
  "gaps": [
    { "topic": "missing topic", "keyword": "the primary search query a ${country} user types for this gap", "why": "why it matters for the ${country} market", "intent": "informational|commercial|transactional", "priority": "high|medium|low" }
  ],
  "suggestions": [
    { "title": "proposed new article title (<=60 chars)", "cluster": "which cluster it strengthens", "targetKeyword": "primary kw", "rationale": "1 sentence", "format": "guide|comparison|faq|listicle|how-to" }
  ],
  "internalLinks": [
    { "from": "topic/keyword", "to": "topic/keyword", "reason": "why link these" }
  ]
}
Rules:
- clusters: group the EXISTING titles (reflect what's there).
- keywordClusters: 5-8 NEW content clusters to create. Each = ONE primaryKeyword + 8-10 related keywords that share the primary's search intent but each target a UNIQUE angle/sub-topic (genuinely different facets a searcher wants — NOT synonyms) + 2-3 "angles" (distinct article titles attacking the cluster from different viewpoints). EVERY keyword must be how a ${country} user actually searches. THESE keywordClusters (primary + related keywords) are exactly what gets pushed to Airtable for the article writer — every keyword must be a real, writable content target.
- gaps: each gap MUST include a "keyword" — the primary ${country} search query for it (not just a topic name).
- gaps + suggestions: you are planning content to win ${country} searchers. EVERY gap "topic" and suggestion "title" MUST carry an explicit ${country} angle, and EVERY targetKeyword MUST be how a ${country} user actually searches. A generic title/topic with NO ${country} relevance is INVALID — rewrite it. The site's service can be foreign (e.g. UK visas); then plan for ${country} users of that service.
  Example for India: topic "UK Skilled Worker Visa — guide for Indian applicants"; title "UK Skilled Worker Visa from India: Eligibility & Documents"; targetKeyword "uk skilled worker visa for indians". Mirror this ${country} framing every time.
- 4-7 clusters, 5-8 gaps, 6-10 suggestions, 3-5 internalLinks. Specific to the niche AND ${country}. YMYL: factual.`,
    }],
  });
  // Robust JSON extraction
  let json = txt.trim();
  const fence = json.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) json = fence[1].trim();
  const start = json.indexOf('{'); const end = json.lastIndexOf('}');
  if (start >= 0 && end > start) json = json.slice(start, end + 1);
  try { const o = JSON.parse(json); o._targetMarket = country; return o; }
  catch (e) { return { clusters: [], keywordClusters: [], gaps: [], suggestions: [], internalLinks: [], _targetMarket: country, _parseError: true, _raw: txt.slice(0, 500) }; }
}

// Generic: ask Claude to draft the "after" value for any proposal, given the finding.
export async function draftFix({ finding, pageContext, siteId }) {
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 400,
    messages: [{
      role: 'user',
      content: `An automated audit found this issue. Draft the concrete fix value a human will review.
Issue: ${finding.title}
Detail: ${finding.detail || ''}
Page: ${finding.page || ''}
Channel: ${finding.channel || ''}
Page context: ${JSON.stringify(pageContext || {}).slice(0, 600)}

Output only the proposed fix (the value to apply), nothing else.`,
    }],
  });
  return txt.trim();
}

// Content-decay REFRESH (not a redraft). Produces a conservative "freshness"
// Substantive content-refresh brief for a decaying page (editable prompt: content.decay).
// Returns markdown text — a real improvement plan a writer can execute, not a date bump.
export async function decayBrief({ page, pageContext, siteId }) {
  const p = page || {};
  const txt = await complete({
    system: sys('content.decay', siteId), promptKey: 'content.decay',
    maxTokens: 1200, temperature: 0.4,
    messages: [{
      role: 'user',
      content: `Write a content-refresh brief for this decaying page.
URL: ${p.url || p.page || ''}
Decline: lost ${p.clicksLost} clicks (${p.pctDrop}% drop); average position drifted ${p.positionDrift > 0 ? '+' + p.positionDrift + ' (worse)' : p.positionDrift}.

Current page content (excerpt — base the plan on THIS, do not invent facts):
${(pageContext && pageContext.excerpt) || '(could not fetch the live page)'}`,
    }],
  });
  return txt;
}

// Full REWRITE of a decaying page — expand/update the EXISTING article per the decay
// refresh brief (NOT a new article, NOT a bolt-on block). Returns the complete updated
// post body as HTML. Editable prompt: content.refresh.
export async function refreshArticle({ page, currentContent, brief, linkCandidates, feedback, priorDraft, siteId }) {
  const p = page || {};
  const links = (linkCandidates || []).slice(0, 60).map((c) => `${c.title} → ${c.url}`).join('\n');
  const txt = await complete({
    system: sys('content.refresh', siteId), promptKey: 'content.refresh',
    // A long article + additions can exceed 8k tokens and get CUT OFF mid-way (Karim saw
    // a refresh "cut off before the full thing"). Runs in the /content-rewrite background
    // job, free of the ~95s request cap, so give it a large ceiling and time.
    maxTokens: 16000, timeoutMs: 220000, deadlineMs: 420000, temperature: 0.5,
    messages: [{
      role: 'user',
      content: `AUDIT then REFRESH this EXISTING page so it recovers its lost rankings. This is an update, NOT a rewrite: keep the article's structure, wording and voice largely intact and surgically improve only what the brief flags (stale info, intent match, thin sections, missing FAQs/sub-topics, internal links, snippet structure). A reader should recognise it as the same page, improved. Keep it AT LEAST as long as the original — never shorten it; only trim genuinely redundant sentences. Output the COMPLETE article to the end — never stop mid-section or mid-sentence. Do NOT start from scratch and do NOT add a visible "updated on" banner.
${feedback ? `\n=== THE USER REVIEWED THE LAST DRAFT AND ASKS FOR THESE CHANGES (HIGHEST PRIORITY — apply them exactly) ===\n${String(feedback).slice(0, 2000)}\n${priorDraft ? `\n=== THE DRAFT THEY ARE COMMENTING ON (revise THIS to satisfy their request; keep everything else) ===\n${String(priorDraft).slice(0, 24000)}\n` : ''}` : ''}

PAGE: ${p.title || ''} — ${p.url || p.page || ''}

=== REFRESH BRIEF (the plan to execute) ===
${brief || '(no brief supplied — improve depth, freshness, structure, FAQs and internal links)'}

=== CURRENT PAGE CONTENT (refresh/expand THIS; keep it; do not invent facts beyond it and the brief) ===
${(currentContent || '').slice(0, 24000)}

=== REAL INTERNAL-LINK TARGETS (this site's actual pages — the ONLY URLs you may link to) ===
${links || '(none available — add NO internal links rather than invent any)'}

STYLE RULES (these OVERRIDE the brief — obey even if the brief says otherwise):
- NEVER display a raw/bare URL as visible text. EVERY link must be a proper <a href="…">natural anchor text</a> hyperlink — e.g. write <a href="…">book a free consultation</a>, never the literal "https://…" as words.
- Internal links are OPTIONAL — NEVER force them. Add one ONLY where it genuinely helps the reader at that exact point; if nothing is truly relevant, add NONE (zero internal links is a perfectly good outcome — do not pad, and never add a link just because the list or the brief offers one). When you do link, the href must be an EXACT URL from the list above — never invent, guess or modify a URL, and never link to an email address.
- Calls to action: send readers to BOOK A FREE CONSULTATION — hyperlink an anchor like "book a free consultation" to the site's consultation/booking page (choose it from the list above: a URL containing "free-consultation", "book", "consult", "appointment" or, failing those, "contact"). You may also give the phone number. NEVER tell readers to email and never output an email address as a CTA.
- No dividers/section-break lines (no <hr>). No "Related Resources / Further Reading / Useful Links" list section — weave links into the prose.
- OMIT any section with no real, verified content — never a "No cases verified"/"None found"/placeholder row or empty table.

Output ONLY the complete, updated article body as clean HTML. No preamble, no code fences, no commentary.`,
    }],
  });
  return txt;
}

// block to PREPEND to a decaying page: an updated lede + a few targeted points
// that re-establish relevance for the queries it's losing. Grounded strictly in
// the existing page content — no invented facts (critical for YMYL/legal).
// Returns { heading, intro, points[], note } as data; the server assembles HTML.
export async function refreshContent({ url, title, currentText, niche, decay, monthYear, siteId }) {
  const txt = await complete({
    system: SYSTEM(siteId), promptKey: 'content.rules',
    maxTokens: 700, temperature: 0.25,
    messages: [{
      role: 'user',
      content: `Write a SHORT "freshness refresh" block to add to the TOP of an existing page that has lost search rankings. This is a REFRESH, not a rewrite — reinforce and update what's already there; do NOT contradict or duplicate the body wholesale.

Page title: ${title || '(none)'}
URL: ${url || ''}
Niche: ${niche || '(general)'}
Decline: lost ${decay && decay.clicksLost != null ? decay.clicksLost : '?'} clicks (${decay && decay.pctDrop != null ? decay.pctDrop : '?'}% drop); avg position moved ${decay && decay.positionDrift != null ? (decay.positionDrift > 0 ? '+' + decay.positionDrift + ' (worse)' : decay.positionDrift + ' (better)') : '?'}.
Current page content (verbatim excerpt — use ONLY facts present here, invent nothing):
"""${(currentText || '').slice(0, 3500)}"""

Rules:
- Base the block ONLY on the article's SUBJECT MATTER from the excerpt. IGNORE site-wide navigation, footers, marketing blurbs, ratings/review counts ("trusted by N users", star ratings), app/product feature lists, badges and calls-to-action — that is page chrome, NOT the article.
- Strictly grounded: if a fact isn't in the excerpt, don't state it. NEVER invent statistics, dates, prices, legal claims, or guarantees. This may be a legal/financial (YMYL) page — accuracy over flourish.
- Every piece must add REAL, specific, decision-relevant value about the topic. NO generic filler ("we've updated this page", "explore our features", restating that a product exists).
- "heading": a short, TOPICAL H2 about the article's subject (a sharper angle or a "what to know now" framing). Avoid a bare "Updated for ${monthYear || 'this year'}".
- "intro": 1–2 sentences of genuinely useful, topic-specific context for someone searching now (${monthYear || 'this year'}).
- "points": 3–5 specific, decision-relevant takeaways ABOUT THE TOPIC, drawn from the excerpt (each ≤ 22 words). Never product/app features or marketing.
- "note": one short, relevant line (no fake urgency, no invented offers).
- If the excerpt contains NO substantive article content (only chrome/marketing/nav), return empty strings and an empty points array — do NOT fabricate a block.

Output ONLY a JSON object: {"heading":"...","intro":"...","points":["...","..."],"note":"..."}`,
    }],
  });
  let obj;
  try { obj = JSON.parse(txt.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); } catch (e) { obj = null; }
  if (!obj || typeof obj !== 'object') return { heading: '', intro: txt.slice(0, 400), points: [], note: '' };
  return {
    heading: String(obj.heading || '').slice(0, 120),
    intro: String(obj.intro || '').slice(0, 600),
    points: Array.isArray(obj.points) ? obj.points.map((p) => String(p).slice(0, 160)).slice(0, 6) : [],
    note: String(obj.note || '').slice(0, 300),
  };
}

// Executive narrative — Claude writes a weekly story OVER pre-computed metrics.
// CRITICAL: it narrates the numbers; it must never invent or recompute them.
export async function narrate({ siteName, metrics, siteId }) {
  const txt = await complete({
    system: sys('report.narrate', siteId),
    promptKey: 'report.narrate',
    maxTokens: 700,
    messages: [{ role: 'user', content: `Site: ${siteName}\n\nComputed metrics (do not alter these numbers):\n${JSON.stringify(metrics, null, 1).slice(0, 6000)}\n\nWrite the weekly executive briefing.` }],
  });
  return txt.trim();
}

// Internal-link suggestions. Given a source page's text + a CLOSED LIST of
// candidate target pages (so Claude cannot invent URLs), propose contextual
// internal links. Returns [{ anchor, targetUrl, reason }].
export async function internalLinkSuggestions({ sourceUrl, sourceTitle, sourceText, candidates, siteId }) {
  const list = (candidates || []).slice(0, 150).map((c, i) => `${i + 1}. ${c.title} → ${c.url}`).join('\n');
  const txt = await complete({
    system: sys('seo.internalLinks', siteId),
    promptKey: 'seo.internalLinks',
    maxTokens: 1200,
    messages: [{ role: 'user', content: `SOURCE PAGE: ${sourceTitle || ''} (${sourceUrl})\n\nSOURCE TEXT (excerpt):\n${(sourceText || '').slice(0, 4500)}\n\nCANDIDATE TARGET PAGES (link only to these):\n${list}\n\nBe generous but precise: propose EVERY genuinely-relevant, helpful in-content link (aim for the 4-8 most useful) — only skip a candidate if linking would be forced or off-topic. The anchor MUST be a phrase that appears verbatim in the SOURCE TEXT above (so it can be inserted), 2-6 words, descriptive. Return the JSON array of internal-link suggestions.` }],
  });
  try {
    const arr = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1));
    const valid = new Set((candidates || []).map((c) => c.url));
    return arr.filter((s) => s && s.anchor && valid.has(s.targetUrl) && s.targetUrl !== sourceUrl)
      .map((s) => ({ anchor: String(s.anchor).slice(0, 80), targetUrl: s.targetUrl, reason: String(s.reason || '').slice(0, 120) }));
  } catch (e) { return []; }
}

// External-link suggestions: propose authoritative OUTBOUND links (to high-trust
// sources — official/gov, standards bodies, established publications) for a page,
// using anchor text that already appears in the page so it can be applied cleanly.
// Returns [{ anchor, targetUrl, source, reason }].
export async function externalLinkSuggestions({ url, title, text, niche, siteId }) {
  const txt = await complete({
    system: sys('seo.externalLinks', siteId),
    promptKey: 'seo.externalLinks',
    maxTokens: 900,
    messages: [{ role: 'user', content: `PAGE URL: ${url}\nTITLE: ${title || ''}\nNICHE: ${niche || ''}\n\nPAGE TEXT (excerpt):\n${(text || '').slice(0, 5000)}\n\nReturn the JSON array of authoritative external-link suggestions.` }],
  });
  try {
    const arr = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1));
    return (Array.isArray(arr) ? arr : [])
      .filter((s) => s && s.anchor && s.targetUrl && /^https?:\/\//i.test(s.targetUrl))
      .map((s) => ({ anchor: String(s.anchor).slice(0, 80), targetUrl: String(s.targetUrl), source: String(s.source || '').slice(0, 60), reason: String(s.reason || '').slice(0, 140) }))
      .slice(0, 20);
  } catch (e) { return []; }
}

// AI-SEO fact extraction. Pull the citable, extractable facts from a page and
// propose a FAQPage JSON-LD + concrete factual additions that make the page
// easier for LLMs/answer engines to cite. Returns { facts, faqs, suggestions }.
export async function extractCitableFacts({ url, title, text, niche, siteId }) {
  const txt = await complete({
    system: sys('seo.pageFacts', siteId),
    promptKey: 'seo.pageFacts',
    maxTokens: 1100,
    messages: [{ role: 'user', content: `URL: ${url}\nTITLE: ${title || ''}\nNICHE: ${niche || ''}\n\nPAGE TEXT (excerpt):\n${(text || '').slice(0, 6000)}\n\nReturn the JSON.` }],
  });
  try {
    const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return { facts: o.facts || [], faqs: o.faqs || [], suggestions: o.suggestions || [] };
  } catch (e) { return { facts: [], faqs: [], suggestions: [], _parseError: true }; }
}

// grill-me: produce a plan BEFORE any code/changes. Grills the brief, surfaces
// open questions/risks, and sequences the work. Returns a markdown plan.
export async function projectPlan({ siteName, niche, baseUrl, keyPages, scores, goals, siteId }) {
  const txt = await complete({
    system: sys('plan.project', siteId),
    promptKey: 'plan.project',
    maxTokens: 1100,
    messages: [{ role: 'user', content: `Site: ${siteName || baseUrl} (${baseUrl})\nNiche: ${niche || 'unknown'}\nGoals: ${goals || 'reach 100/100 Lighthouse across Performance/Accessibility/Best-Practices/SEO + improve AI citation, with human approval before publishing.'}\nCurrent scores: ${scores ? JSON.stringify(scores) : 'not yet audited'}\nKey pages: ${(keyPages || []).map((p) => p.name || p.path || p).join(', ') || 'not specified'}\n\nWrite the plan.` }],
  });
  return txt.trim();
}

// Cluster a flat keyword list into labelled topic clusters with search intent
// and a suggested content title/format. Claude ONLY groups + labels — it must
// use the EXACT keyword strings provided (no inventing keywords); volumes/gaps
// are computed deterministically by the caller.
// ONE competitor article → 3-5 keyword clusters (each = a new article) so the site can
// surround and out-rank that topic (Competitors screen "Take over this topic"). Uses ONLY
// the real keywords supplied (with volumes) when there are any; niche via sys() geo block.
export async function competitorClusters({ topic, competitorUrl, keywords, siteName, siteId, market, count = 4 }) {
  const list = (keywords || []).slice(0, 120).map((k) => `${k.keyword}${k.volume ? ` (${k.volume})` : ''}`).join('\n');
  const country = (market && market.country) || 'United Kingdom';
  const scope = (market && market.scope) ? market.scope + '\n\n' : '';
  const n = Math.min(Math.max(Number(count) || 4, 3), 5);
  const txt = await complete({
    system: sys('content.competitorClusters', siteId),
    promptKey: 'content.competitorClusters',
    maxTokens: 3000,
    messages: [{ role: 'user', content: `${scope}Site: ${siteName || ''}\nTARGET MARKET: ${country}\nCOMPETITOR ARTICLE: ${topic}${competitorUrl ? ` (${competitorUrl})` : ''}\n\nReal related keywords (with monthly volume):\n${list || '(none available — propose realistic phrases and say they are unverified)'}\n\nReturn ${n} clusters as the JSON.` }],
  });
  const clean = (arr) => (arr || []).filter((c) => c && (c.label || c.suggestedTitle) && Array.isArray(c.keywords)).slice(0, 5);
  try {
    const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return clean(o.clusters);
  } catch (e) {
    // Truncated JSON → salvage every complete cluster object.
    const salvaged = [];
    const re = /\{\s*"label"[\s\S]*?"keywords"\s*:\s*\[[^\]]*\][\s\S]*?\}/g;
    let m; while ((m = re.exec(txt)) !== null) { try { const c = JSON.parse(m[0]); if (Array.isArray(c.keywords)) salvaged.push(c); } catch (_) {} }
    return clean(salvaged);
  }
}

// Content Radar "Court judgments": score each NEW judgment 0-10 for relevance to this firm's
// clients/practice areas + a 2-sentence summary + a client-facing article title (the rival
// system Karim cited scores every new judgment and blogs the relevant ones the same day).
// items: [{ caseName, citation, court, published, opening }] → same-order array of
// { relevance, area, summary, articleTitle } (null where the model gave nothing usable).
// Haiku by default: a short, high-volume triage task.
export async function scoreJudgments({ items, focus, siteName, siteId }) {
  if (!Array.isArray(items) || !items.length) return [];
  const list = items.map((it, i) => `### [${i}] ${it.caseName || ''} ${it.citation || ''} | ${it.court || ''} | ${String(it.published || '').slice(0, 10)}\n${String(it.opening || '(opening not available — judge from the case name and court)').slice(0, 2500)}`).join('\n\n');
  const txt = await complete({
    system: sys('judgments.relevance', siteId),
    promptKey: 'judgments.relevance',
    model: modelFor('judgments.relevance') || 'claude-haiku-4-5-20251001',
    maxTokens: 300 + items.length * 230,
    timeoutMs: 60000, deadlineMs: 90000,
    messages: [{ role: 'user', content: `FIRM: ${siteName || ''}\nPRACTICE AREAS / CLIENTS: ${focus || '(not stated — use the site context above)'}\n\nNEW JUDGMENTS (opening of each):\n\n${list}\n\nReturn the JSON.` }],
  });
  const out = new Array(items.length).fill(null);
  const take = (r) => {
    const i = Number(r && r.i);
    const rel = Number(r && r.relevance);
    if (!Number.isInteger(i) || i < 0 || i >= items.length || !Number.isFinite(rel)) return;
    out[i] = { relevance: Math.max(0, Math.min(10, Math.round(rel))), area: String(r.area || '').slice(0, 40), summary: String(r.summary || '').slice(0, 600), articleTitle: String(r.articleTitle || '').slice(0, 120) };
  };
  try { const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); (o.results || []).forEach(take); }
  catch (e) {   // truncated JSON → salvage each complete result object
    const re = /\{\s*"i"\s*:\s*\d+[\s\S]*?\}/g; let m;
    while ((m = re.exec(txt)) !== null) { try { take(JSON.parse(m[0])); } catch (_) {} }
  }
  return out;
}

export async function clusterKeywords({ keywords, siteName, niche, siteId, timeoutMs, deadlineMs, model }) {
  const list = (keywords || []).slice(0, 140).map((k) => `${k.keyword}${k.volume ? ` (${k.volume})` : ''}`).join('\n');
  // Haiku by DEFAULT (measured 12.7s vs Sonnet 24.8s p50 and a >60s tail on this exact
  // payload — the tail was aborting the whole Content Plan). An explicit caller model or an
  // admin per-prompt override still wins. maxTokens 3000: real output measured ~1900 tokens,
  // and the salvage parser below already recovers a truncated tail.
  const m = model || modelFor('content.cluster') || 'claude-haiku-4-5-20251001';
  const txt = await complete({
    system: [{ type: 'text', text: P('content.cluster', siteId) }],   // per-site prompt when set
    promptKey: 'content.cluster',
    model: m,
    maxTokens: 3000,
    timeoutMs, deadlineMs,
    messages: [{ role: 'user', content: `Site: ${siteName || ''}\nNiche: ${niche || ''}\n\nKeywords (with volume):\n${list}\n\nReturn the clustered JSON.` }],
  });
  // Parse; if the JSON was truncated, salvage whatever complete cluster objects exist.
  try {
    const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return (o.clusters || []).filter((c) => c && c.label && Array.isArray(c.keywords));
  } catch (e) {
    const salvaged = [];
    const re = /\{\s*"label"[\s\S]*?"keywords"\s*:\s*\[[^\]]*\][\s\S]*?\}/g;
    let m; while ((m = re.exec(txt)) !== null) { try { const c = JSON.parse(m[0]); if (c.label && Array.isArray(c.keywords)) salvaged.push(c); } catch (_) {} }
    return salvaged;
  }
}

// Filter a keyword-gap list down to terms genuinely relevant to THIS site's niche /
// services, using its geo_context. Fixes off-niche gaps (e.g. a broad legal rival
// surfacing immigration/jobs keywords for an ILA-only site). Fail-open: on any error,
// or if it would nuke everything, returns the input unchanged.
export async function filterKeywordsByNiche({ keywords, niche, siteName, siteId }) {
  const all = keywords || [];
  const list = all.slice(0, 200);      // only these are ever shown to the model
  const remainder = all.slice(200);    // never evaluated — pass through unfiltered (don't drop)
  if (!list.length || !niche) return all;
  const txt = await complete({
    system: [{ type: 'text', text: `You filter a keyword list down to terms this specific business could actually SERVE.

STEP 1: From the CONTEXT, identify the site's SPECIFIC SERVICES — the exact things it is hired to do, including every document, instrument, transaction type, product and counterparty it names.
STEP 2: KEEP a keyword ONLY if the searcher wants one of THOSE SPECIFIC SERVICES (or is at a decision point that leads directly to one).

KEEP generously WITHIN those services — this is how the business is actually found:
- the named documents/instruments/transactions themselves (and their abbreviations, forms, certificates, costs, process, timing, "do I need…", "who can witness…");
- specific providers/lenders/products the site works with;
- the problems and consequences that lead someone to buy that service.
Do NOT drop something just because it is narrow, low-volume or phrased as a question.

DROP — this is the part that matters most — anything in the same INDUSTRY or PROFESSION but a DIFFERENT SERVICE. "Same industry" is NOT relevance:
- a firm that does independent legal advice on guarantees/mortgages must DROP divorce, personal injury, legal aid, no-win-no-fee, conveyancing quotes, "find a solicitor", law-society/regulator lookups — it does not sell those;
- a dental clinic must DROP general "doctor"/hospital terms.
If this business would have to refer the searcher to someone else, DROP it.

Also DROP: other companies' brand names (and anything asking whether a named company is legit/safe/reviews), jobs/careers/salary terms, directories and regulators, generic profession lookups, and definitions of unrelated concepts.

If a TARGET MARKET is stated in the context, DROP keywords aimed at a DIFFERENT country or market — a UK business does not want questions about another country's system, even in the same service area.

Be STRICT: a short, precise list is far more valuable than a broad one. High search volume is NOT a reason to keep something off-service. Return ONLY a JSON array of the kept keywords (exact strings copied from the input). No prose.` }],
    model: 'claude-haiku-4-5-20251001',   // fast — a filtering task; keeps the gap route under the edge timeout
    maxTokens: 6000,   // 200 echoed keywords can exceed 3000 output tokens — truncation broke the JSON and silently disabled the filter
    temperature: 0,
    // TARGET MARKET first: it's appended to the END of long geo_contexts by callers, so a
    // tail-slice used to silently cut it off and the market rule never reached the model.
    messages: [{ role: 'user', content: (() => {
      const s = String(niche);
      const mi = s.indexOf('TARGET MARKET:');
      const market = mi >= 0 ? s.slice(mi).split('\n').slice(0, 2).join('\n') : '';
      const ctxBody = (mi >= 0 ? s.slice(0, mi) : s).slice(0, 1700);
      return `SITE: ${siteName || ''}\n${market ? market + '\n' : ''}\nNICHE / CONTEXT (what this site is about + offers):\n${ctxBody}\n\nKEYWORDS:\n${list.join('\n')}\n\nReturn the JSON array of only the relevant keywords.`;
    })() }],
  });
  try {
    const arr = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1));
    const keep = new Set(arr.map((x) => String(x).toLowerCase().trim()));
    // Filter ONLY the slice the model actually saw; keywords past index 200 were
    // never shown, so append them unchanged rather than silently dropping them.
    const filtered = list.filter((k) => keep.has(String(k).toLowerCase().trim()));
    if (!filtered.length) return all;   // model nuked the shown slice → fail open
    return filtered.concat(remainder);
  } catch (e) { return all; }
}

// A long judgment can't be sent whole, and a head-only slice loses the OUTCOME — English
// judgments state the decision at the END ("Conclusion" / "Disposal" / "For these reasons…").
// Keep the opening (parties, court, date, judges, issues) AND the conclusion, same budget.
const JUDGMENT_END_RE = /\n[^\n]{0,12}\b(conclusions?|disposal|disposition|outcome|result|decision|summary of conclusions)\b[^\n]{0,40}\n|\bfor (?:all )?(?:these|those|the)\b[^.\n]{0,25}\breasons\b/gi;
export function judgmentExcerpt(text, budget = 7000) {
  // Drop trailing page chrome (footer/nav = a run of short lines) so it doesn't eat the budget.
  const lines = String(text || '').trimEnd().split('\n');
  for (let n = 0; n < 80 && lines.length > 1 && lines[lines.length - 1].trim().length < 60; n++) lines.pop();
  const t = lines.join('\n');
  if (t.length <= budget) return t;
  const headLen = Math.round(budget * 0.45), tailLen = budget - headLen;
  // The LAST conclusion marker in the back half of the judgment (not a contents-page entry).
  let at = -1;
  for (const m of t.matchAll(JUDGMENT_END_RE)) if (m.index > t.length / 2) at = m.index;
  const tail = at >= 0 && t.length - at <= tailLen * 3
    ? t.slice(at, at + tailLen)
    : t.slice(-tailLen);
  return `${t.slice(0, headLen)}\n\n[... middle of the judgment omitted ...]\n\n${tail}`;
}

// Synthesize a writer-ready content brief from web RESEARCH (Tavily sources +
// Perplexity grounded answer). Claude structures + writes the brief but must use
// ONLY the supplied research — every fact ties to a provided source, nothing
// invented. UK audience, UK English. Returns structured JSON.
// The page type a push is for (airtable.normalizeCategory values). Blog / unknown → no line, so a
// normal article brief is unchanged. go-legal.ai's dedicated definition / how-to / template writers
// follow the brief's structure, so their briefs must plan THAT page, not a blog article.
const BRIEF_PAGE_TYPE = {
  'Legal Definition': 'a LEGAL DEFINITION page (sections: the definition in plain words; worked examples; common questions) — plan THAT page, not a blog article',
  'How To Guide': 'a HOW-TO GUIDE (what you need before you start; the numbered steps the reader follows; common mistakes; FAQs)',
  'Smart Template': 'a SMART TEMPLATE page for a ready-to-use legal document template (document overview: what it is and when to use it; what the document covers and its key clauses; how to complete it; guidance notes; common questions) — plan THAT page, not a blog article',
  'Legal Pathway': 'a LEGAL PATHWAY page (the route through the legal process, stage by stage: what happens and what to do at each stage)',
  'Case Study': 'a CASE STUDY built only on real, sourced facts (the situation, the legal issue, what happened, the outcome, lessons) — never an invented client story',
  'Expertise Page': 'an EXPERTISE / SERVICE page (who it helps, the problems it solves, how the process works, FAQs)',
};
export async function synthesizeContentBrief({ keyword, title = '', intent, siteName, niche, research, internalLinkCandidates, siteId, market, competitor, caseLaw, judgmentText, judgmentBudget = 7000, operatorNotes = '', contentType = '' }) {
  const sources = (research.sources || []).map((s, i) => `[${i + 1}] ${s.title || ''} — ${s.url}`).join('\n');
  // Case law: the judgment is the primary source, so keep the general material short and give
  // the judgment room — a large judgment + 9k material + 5k output blew the 84s Claude timeout.
  // A user-supplied judgment (bigger budget) gets more general material too — it's the high-value case.
  const material = (research.material || '').slice(0, caseLaw ? (judgmentBudget > 7000 ? 5000 : 3500) : 9000);
  const links = (internalLinkCandidates || []).slice(0, 25).map((p) => `${p.title} → ${p.url}`).join('\n');
  const country = (market && market.country) || 'United Kingdom';
  const scope = (market && market.scope) ? market.scope + '\n\n' : '';
  const briefKey = caseLaw ? 'content.caseLawBrief' : 'content.brief';
  // Case law: inject the judgment (opening + conclusion) so Background/Issues/Decision come from the source.
  const judgeBlock = (caseLaw && judgmentText)
    ? `\n\n=== JUDGMENT TEXT (opening + conclusion; base Background, Issues and Decision on THIS; capture the neutral citation, court, date and judges; take the OUTCOME from the conclusion) ===\n${judgmentExcerpt(judgmentText, judgmentBudget)}`
    : '';
  // Competitors screen: the brief must OUT-DO the competitor's own article (we read it).
  const compBlock = (competitor && competitor.text)
    ? `\n\n=== COMPETITOR ARTICLE TO OUT-DO (${competitor.url || ''}) ===\nTitle: ${competitor.title || ''}\n${String(competitor.text).slice(0, 6000)}\n\nThis brief MUST out-do that competitor article: cover everything it covers, then add what it misses (depth, worked examples, current ${country} rules and figures, common mistakes, FAQs). Never copy its wording. Keep the JSON compact enough to finish: outline 5-8 sections × 2-4 points, keyFacts 5-8, faqs 3-5, internalLinks ≤5.`
    : '';
  // The operator's own brief (from the AI chat, an AI-visibility gap or a news hook) is the plan:
  // keep its angle, structure and specifics; the research only grounds and verifies it.
  const opBlock = String(operatorNotes || '').trim()
    ? `\n\n=== OPERATOR'S BRIEF (AUTHORITATIVE — follow its angle, structure, sections and specifics; use the research and judgment above only to ground and verify it; never contradict or dilute it) ===\n${String(operatorNotes).slice(0, 8000)}`
    : '';
  // Today's date: without it the model guessed the year from its training (a Sept-2026 French brief
  // was titled "… en 2025" while others said 2026).
  const today = new Date().toISOString().slice(0, 10);
  // The topic the operator actually picked (a Content Engine / competitor / news title). Without it
  // the brief followed the bare cluster keyword: "Terms and Conditions Templates…" (keyword
  // "agreement") came back as a generic "Agreements in Germany" brief.
  const squash = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const topicLine = title && squash(title) !== squash(keyword)
    ? `TOPIC (what the operator chose to publish — the brief must be about THIS; if it names another country, adapt it to ${country}; the keyword is the search term to rank for): ${String(title).slice(0, 300)}\n`
    : '';
  const typeLine = BRIEF_PAGE_TYPE[contentType] ? `CONTENT TYPE: ${BRIEF_PAGE_TYPE[contentType]}\n` : '';
  const userMsg = `${scope}TODAY'S DATE: ${today} — any year in the title, meta or "in <year>" wording must be the current year (${today.slice(0, 4)}); dated facts keep their real dates.\nTARGET MARKET: ${country}\n${topicLine}${typeLine}KEYWORD: ${keyword}\nINTENT: ${intent || ''}\nSITE: ${siteName || ''}  NICHE: ${niche || ''}\n\n=== GROUNDED SUMMARY ===\n${research.summary || ''}\n\n=== SOURCE MATERIAL (excerpts) ===\n${material}${judgeBlock}\n\n=== SOURCES ===\n${sources}\n\n=== INTERNAL-LINK CANDIDATES (your real pages) ===\n${links || '(none)'}${compBlock}${opBlock}\n\nWrite the ${country} ${caseLaw ? 'CASE-LAW brief (Background / Issues / Decision / Impact) — every case and statute in "citations" must be real and sourced from the research; anything you cannot source goes in "unverifiedClaims", never stated as fact' : 'content brief'} as JSON.\n\nThe numbered SOURCES list above is attached to the brief automatically: cite sources by number [n], and wherever your format asks for a consolidated source list give only the numbers — never re-type the whole list of titles and URLs.`;
  // Strip ```json fences, slice the outer object, parse. null on failure (truncated JSON).
  const parse = (t) => {
    let s = String(t || '').trim();
    const f = s.match(/```(?:json)?\s*([\s\S]*?)```/); if (f) s = f[1].trim();
    const a = s.indexOf('{'); const z = s.lastIndexOf('}');
    if (a < 0 || z <= a) return null;
    try { return JSON.parse(s.slice(a, z + 1)); } catch { return null; }
  };
  const call = (maxTokens, content) => complete({
    system: sys(briefKey, siteId),
    promptKey: briefKey,
    maxTokens,
    // Runs inside a background job (the push queue / brief jobs — not bound by the ~95s request
    // cap), so give the synthesis room: dense research + a competitor/judgment block, or a site's
    // own long brief spec, make a LONG brief. 240s/attempt within a 300s deadline per call.
    timeoutMs: 240000, deadlineMs: 300000,
    messages: [{ role: 'user', content }],
  });
  // Site brief prompts can ask for a lot (Fast ILA's is a 12-part spec: SERP gaps, schema,
  // compliance flags, sources…): the old 3000/6000-token caps cut it off mid-JSON on BOTH tries,
  // so every Fast ILA push failed with "Brief could not be structured". Output is billed per token
  // actually written, so a higher cap only costs more when the brief really is that long.
  let txt = await call((competitor || caseLaw) ? 10000 : 8000, userMsg);
  let o = parse(txt);
  if (!o) {
    // Truncated / non-JSON → ONE compact retry with more room.
    const first = txt;
    txt = await call(12000, userMsg + '\n\nIMPORTANT: your previous answer was not complete, valid JSON. Return ONLY valid JSON — compact (outline ≤8 sections × ≤4 points, keyFacts ≤8, faqs ≤5, internalLinks ≤5, no re-typed source list) — no prose, no code fences.');
    o = parse(txt);
    // Still cut off → keep every COMPLETE part of the longer answer rather than failing the push.
    if (!o) {
      const longer = String(txt || '').length >= String(first || '').length ? txt : first;
      const s = salvageJson(longer);
      if (s && Object.keys(s).length >= 4 && Object.keys(s).some((k) => /outline|structure|sections/i.test(k))) { o = s; o._salvaged = true; }
    }
  }
  if (o) { o.sources = research.sources || []; return o; }
  return { title: keyword, error: 'brief synthesis parse failed', sources: research.sources || [], _raw: String(txt || '').slice(0, 400), _tail: String(txt || '').slice(-200) };
}

// Rescue a JSON object that was cut off by the output-token limit: keep every COMPLETE element
// and close the brackets still open. One scan tracks strings/escapes and the bracket stack and
// records each comma (outside strings) as a cut point; cut points are tried from the END, so the
// result is the longest valid prefix — a half-written value is dropped, never kept truncated.
// Returns the parsed object, or null.
export function salvageJson(text) {
  let s = String(text || '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*)/); if (fence) s = fence[1];
  const a = s.indexOf('{'); if (a < 0) return null;
  s = s.slice(a);
  const stack = [], cuts = [];
  let inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') { stack.pop(); if (!stack.length) { try { return JSON.parse(s.slice(0, i + 1)); } catch { return null; } } }
    else if (ch === ',') cuts.push([i, stack.slice().reverse().join('')]);
  }
  // Cut right after a finished value (no trailing comma yet): the whole text + closing brackets —
  // unless it ends on a digit (a number cut short, e.g. "wordCount": 2200 → 22, would be wrong).
  if (!inStr && !/[0-9.eE+-]\s*$/.test(s)) { try { return JSON.parse(s + stack.slice().reverse().join('')); } catch { /* fall back to comma cuts */ } }
  for (let k = cuts.length - 1, n = 0; k >= 0 && n < 400; k--, n++) {
    try { return JSON.parse(s.slice(0, cuts[k][0]) + cuts[k][1]); } catch { /* try the previous cut */ }
  }
  return null;
}

// AEO answer-first block. For a TARGET QUERY + page, produce a question-format
// heading + a direct 40-60 word answer (no preamble) + the right real-HTML
// snippet structure (<ol>/<ul> for steps, <table> for comparisons) + an optional
// FAQ. Niche-aware via sys('aeo.answerBlock', siteId). Returns the parsed object
// { heading, format, answer, html, faq } or { error }.
// Parse the answer-block JSON: strip ```json fences, slice the first balanced
// object, JSON.parse. Returns the normalized block, or null so the caller can
// retry / salvage. (Strips fences explicitly so trailing prose after the closing
// ``` can't poison lastIndexOf('}').)
function parseAnswerBlockJson(txt) {
  const t = String(txt || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const s = t.indexOf('{'); const e = t.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try {
    const o = JSON.parse(t.slice(s, e + 1));
    if (!o || (!o.heading && !o.answer)) return null;
    return {
      heading: String(o.heading || ''), format: String(o.format || ''),
      answer: String(o.answer || ''), html: String(o.html || ''),
      faq: Array.isArray(o.faq) ? o.faq.filter((f) => f && f.q && f.a).map((f) => ({ q: String(f.q), a: String(f.a) })) : [],
    };
  } catch (_) { return null; }
}

export async function answerBlock({ url, title, query, currentContent, format, market, siteId }) {
  const content = `TARGET QUERY: ${query || ''}
PAGE TITLE: ${title || '(none)'}
URL: ${url || ''}${format ? '\nDESIRED FORMAT: ' + format : ''}${market ? `\nLOCALIZE strictly for ${market}: cite ${market} authorities/regulators, ${market} law, local currency and spelling — do NOT default to UK unless the market IS the UK.` : ''}

=== CURRENT PAGE CONTENT (ground the answer in THIS; do not invent facts beyond it) ===
${(currentContent || '').slice(0, 6000)}

Produce the answer-first block as STRICT JSON.`;
  const call = (maxTokens, extra) => complete({
    system: sys('aeo.answerBlock', siteId), promptKey: 'aeo.answerBlock',
    maxTokens, temperature: 0.4,
    messages: [{ role: 'user', content: content + (extra || '') }],
  });
  // Primary call. If the JSON is unparseable (almost always truncation), retry
  // ONCE with more token headroom + a compactness nudge before regex-salvage.
  let txt = await call(2800, '');
  let parsed = parseAnswerBlockJson(txt);
  if (!parsed) {
    txt = await call(4096, '\n\nReturn COMPACT, COMPLETE JSON only — no markdown fences; keep the html concise so the JSON closes.');
    parsed = parseAnswerBlockJson(txt);
  }
  if (parsed) return parsed;
  // Final salvage: regex-recover the fields from the raw text so a verbose/truncated
  // block still yields usable content instead of a hard error.
  const grab = (re) => { const m = txt.match(re); return m ? m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\') : ''; };
  const heading = grab(/"heading"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const answer = grab(/"answer"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!heading && !answer) return { error: 'answerBlock parse failed', _raw: txt.slice(0, 400) };
  const fmt = grab(/"format"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const html = grab(/"html"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const faq = [];
  const faqBlock = txt.match(/"faq"\s*:\s*\[([\s\S]*?)\]/);
  if (faqBlock) {
    const re = /\{\s*"q"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"a"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
    let m; while ((m = re.exec(faqBlock[1])) !== null) {
      faq.push({ q: m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n'), a: m[2].replace(/\\"/g, '"').replace(/\\n/g, '\n') });
    }
  }
  return { heading, format: fmt, answer, html, faq, _salvaged: true };
}

// AEO snippet-format classifier. Given a QUERY (+ optional SERP features),
// classify the winning snippet format. Returns the parsed { format, reason }.
export async function classifySnippetFormat({ query, serpFeatures, siteId }) {
  const txt = await complete({
    system: sys('aeo.snippetFormat', siteId),
    promptKey: 'aeo.snippetFormat',
    maxTokens: 200, temperature: 0,
    messages: [{ role: 'user', content: `QUERY: ${query || ''}${serpFeatures ? `\nSERP FEATURES: ${typeof serpFeatures === 'string' ? serpFeatures : JSON.stringify(serpFeatures).slice(0, 600)}` : ''}\n\nReturn the classification JSON.` }],
  });
  try {
    const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return { format: String(o.format || ''), reason: String(o.reason || '') };
  } catch (e) { return { format: '', reason: '', _parseError: true }; }
}

export default { metaDescription, titleRewrite, altText, draftFix, narrate, internalLinkSuggestions, extractCitableFacts, projectPlan, clusterKeywords, synthesizeContentBrief, decayBrief, refreshArticle, answerBlock, classifySnippetFormat, complete };
