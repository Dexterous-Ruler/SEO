// ===========================================================================
// Indexing — get newly published pages found and indexed, on every site.
//
//   1. FIND   pages of every public post type (posts, pages, recipes, glossary…) published
//             in the last 30 days, read from WordPress — so n8n articles count too.
//   2. CHECK  ask Google (URL Inspection API) whether each one is indexed, and if not, why.
//   3. PUSH   pages Google hasn't indexed → Google's Indexing API (works only once it is
//             switched on in the Google Cloud project and the Google account is an Owner;
//             Google only promises it for job and livestream pages). New pages → IndexNow
//             (Bing, Yandex, Seznam, Naver…) with the key the Sentinel mu-plugin serves (1.23.0+).
//
// The result per site, with Google's own error in plain English, is kept in app_secrets so the
// Indexing tab and the weekly alert say what actually happened. Until now the daily job re-sent
// the same ~200 old pages, never sent recipes/glossary/other post types, and its failures (every
// day since June) never reached anyone.
// ===========================================================================
import { db, credsForSite } from './supabase.js';
import { WordPressClient } from '../src/wp/client.js';
import * as gscIndex from './gsc-index.js';
import * as indexnow from './indexnow.js';

const DAY = 86400000;
const WINDOW_DAYS = 30;          // "new" = published in the last 30 days
const MAX_URLS = 200;            // newest first (GoodFor alone publishes ~130 a month)
const INSPECT_PER_RUN = 40;      // URL Inspection is ~2s a call (8 run in parallel)
const RECHECK_AFTER = 12 * 3600000;
const GOOGLE_PER_RUN = 15;       // the Indexing API allows 200 a day for ALL sites together
const REPUSH_AFTER = 7 * DAY;    // ask Google about the same page at most once a week
// Post types that are never pages a visitor (or Google) should land on.
const SKIP_TYPES = new Set(['attachment', 'nav_menu_item', 'wp_block', 'wp_template', 'wp_template_part', 'wp_navigation', 'wp_global_styles', 'wp_font_family', 'wp_font_face', 'elementor_library']);

const stateKey = (siteId) => 'indexing:' + siteId;
export async function getStatus(siteId) {
  try { const raw = await db.getAppSecret(stateKey(siteId)); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

// Google's API errors, said the way Karim can act on them.
export function plainGoogleError(msg) {
  const m = String(msg || '');
  if (/has not been used in project|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(m)) return 'The “Web Search Indexing API” is switched off in the Google Cloud project the dashboard signs in with. Switch it on there.';
  if (/ownership|Permission denied|PERMISSION_DENIED/i.test(m)) return 'The connected Google account is not an Owner of this site in Search Console. Make it an Owner (Search Console → Settings → Users and permissions).';
  if (/insufficient authentication scopes|SCOPE_INSUFFICIENT/i.test(m)) return 'Reconnect Google: the sign-in does not include permission to submit pages.';
  if (/invalid_grant|expired or revoked/i.test(m)) return 'The Google sign-in has expired. Reconnect Google.';
  if (/quota|RESOURCE_EXHAUSTED|rateLimit/i.test(m)) return 'Google’s daily limit (200 pages for all sites together) is used up. The rest go tomorrow.';
  return m.slice(0, 200);
}
const isSetupError = (m) => /has not been used in project|is disabled|SERVICE_DISABLED|accessNotConfigured|ownership|Permission denied|PERMISSION_DENIED|scopes|invalid_grant|expired or revoked|not configured/i.test(String(m || ''));

// Why Google hasn't indexed a page, from its URL Inspection result.
const FETCH = {
  SOFT_404: 'Google sees it as an empty or “not found” page',
  NOT_FOUND: 'Google gets a “not found” error',
  ACCESS_DENIED: 'Google is asked to log in',
  ACCESS_FORBIDDEN: 'Google is blocked from the page (403), often by the hosting firewall',
  SERVER_ERROR: 'The server returned an error to Google',
  REDIRECT_ERROR: 'The page redirects in a loop or to a broken page',
  BLOCKED_4XX: 'Google gets an error when it opens the page',
  BLOCKED_ROBOTS_TXT: 'robots.txt blocks Google from this page',
  INTERNAL_CRAWL_ERROR: 'Google had a crawl error on its side',
  INVALID_URL: 'Google says the address is invalid',
};
export function plainReason(g) {
  if (!g) return 'Not checked yet';
  if (g.error) return 'Could not check: ' + String(g.error).slice(0, 120);
  if (g.indexed) return 'Indexed';
  if (g.indexing === 'BLOCKED_BY_META_TAG' || g.indexing === 'BLOCKED_BY_HTTP_HEADER') return 'The page tells Google not to index it (noindex)';
  if (g.robots === 'DISALLOWED') return FETCH.BLOCKED_ROBOTS_TXT;
  if (g.fetch && FETCH[g.fetch]) return FETCH[g.fetch];
  const cov = String(g.coverage || '');
  if (/unknown to google/i.test(cov)) return 'Google has not found this page yet';
  if (/discovered/i.test(cov)) return 'Google knows about it but has not crawled it yet';
  if (/crawled/i.test(cov)) return 'Google crawled it but chose not to index it (often thin or duplicate content)';
  if (/duplicate|canonical/i.test(cov)) return 'Google treats it as a copy of another page';
  if (/redirect/i.test(cov)) return 'The page redirects somewhere else';
  return cov || 'Not indexed';
}

// Every public post type's pages published since `sinceIso`, newest first.
export async function recentUrls(wp, sinceIso) {
  let types = null;
  for (const ctx of ['edit', 'view']) {   // `viewable` is only in the edit context
    try {
      const t = await wp.request(`/types?context=${ctx}`, { retries: 1, timeoutMs: 15000 });
      types = Object.values(t || {}).filter((x) => x && x.rest_base && (x.rest_namespace || 'wp/v2') === 'wp/v2' && x.viewable !== false && !SKIP_TYPES.has(x.slug));
      break;
    } catch (e) { /* try the next context */ }
  }
  if (!types || !types.length) types = [{ slug: 'post', rest_base: 'posts' }, { slug: 'page', rest_base: 'pages' }];
  const out = [];
  for (let i = 0; i < types.length; i += 4) {
    await Promise.all(types.slice(i, i + 4).map(async (t) => {
      const q = new URLSearchParams({ status: 'publish', after: sinceIso, orderby: 'date', order: 'desc', per_page: '100', _fields: 'link,date_gmt' });
      try {
        const rows = await wp.request(`/${t.rest_base}?${q}`, { retries: 1, timeoutMs: 20000 });
        for (const r of Array.isArray(rows) ? rows : []) if (r && r.link) out.push({ url: r.link, published: r.date_gmt ? r.date_gmt + 'Z' : null, type: t.slug });
      } catch (e) { /* a type with its own REST controller that can't be listed is skipped */ }
    }));
  }
  const seen = new Set();
  return out.filter((u) => !seen.has(u.url) && seen.add(u.url))
    .sort((a, b) => String(b.published || '').localeCompare(String(a.published || '')));
}

export async function runSite(site, { manual = false } = {}) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const prev = (await getStatus(site.id)) || {};
  const status = { at: nowIso, urls: [], google: prev.google || null, indexnow: prev.indexnow || null, error: null };
  const save = () => db.setAppSecret(stateKey(site.id), JSON.stringify(status)).catch(() => {});

  let wp, baseUrl;
  try {
    const c = await credsForSite(site.id);
    baseUrl = c.baseUrl;
    wp = new WordPressClient({ baseUrl: c.baseUrl, username: c.username, appPassword: c.appPassword });
  } catch (e) { status.error = 'Could not sign in to WordPress: ' + String(e.message || e).slice(0, 160); await save(); return status; }

  // 1. FIND
  const found = await recentUrls(wp, new Date(now - WINDOW_DAYS * DAY).toISOString());
  const old = new Map((prev.urls || []).map((u) => [u.url, u]));
  const urls = found.slice(0, MAX_URLS).map((u) => ({ ...(old.get(u.url) || {}), ...u }));
  status.urls = urls;

  // 2. CHECK with Google (re-check pages not yet indexed twice a day, indexed ones weekly)
  const saStr = await db.getGscSa(site.id).catch(() => null);
  const sa = saStr ? JSON.parse(saStr) : null;
  if (sa && site.gsc_property) {
    const age = (u) => now - Date.parse((u.google && u.google.checkedAt) || 0);
    const due = urls.filter((u) => !u.google || age(u) > (u.google.indexed ? 7 * DAY : RECHECK_AFTER)).slice(0, INSPECT_PER_RUN);
    if (due.length) {
      let res;
      try { res = await gscIndex.inspectUrls(sa, site.gsc_property, due.map((u) => u.url)); }
      catch (e) { res = due.map((u) => ({ url: u.url, error: String(e.message || e) })); }
      const by = new Map((res || []).filter(Boolean).map((r) => [r.url, r]));
      for (const u of due) {
        const r = by.get(u.url); if (!r) continue;
        u.google = { indexed: !r.error && !!r.indexed, coverage: r.coverageState || null, fetch: r.pageFetchState || null, indexing: r.indexingState || null, robots: r.robotsState || null, lastCrawl: r.lastCrawl || null, error: r.error ? plainGoogleError(r.error) : null, checkedAt: nowIso };
      }
    }
  }

  // 3a. PUSH to Google: pages it hasn't indexed, newest first. A setup error (API off, not an
  // Owner) stops the automatic retries until tomorrow; a manual run always tries again.
  const setupBlocked = !manual && prev.google && prev.google.setup && now - Date.parse(prev.google.at || 0) < 20 * 3600000;
  const toGoogle = urls.filter((u) => !(u.google && u.google.indexed) && !(u.googlePushedAt && now - Date.parse(u.googlePushedAt) < REPUSH_AFTER)).slice(0, GOOGLE_PER_RUN);
  if (!sa) status.google = { at: nowIso, error: 'Google is not connected. Connect it on the Search Console screen.', setup: true };
  else if (toGoogle.length && !setupBlocked) {
    try {
      const r = await gscIndex.submitUrls(sa, toGoogle.map((u) => u.url), { type: 'URL_UPDATED' });
      const byUrl = new Map(urls.map((u) => [u.url, u]));
      for (const x of r.results) if (x.ok && byUrl.get(x.url)) byUrl.get(x.url).googlePushedAt = nowIso;
      const firstErr = (r.results.find((x) => !x.ok) || {}).error || null;
      status.google = { at: nowIso, sent: r.submitted, ok: r.succeeded, failed: r.failed, error: firstErr ? plainGoogleError(firstErr) : null, detail: firstErr ? String(firstErr).slice(0, 300) : null, setup: !!(firstErr && !r.succeeded && isSetupError(firstErr)) };
    } catch (e) {
      status.google = { at: nowIso, sent: 0, ok: 0, failed: toGoogle.length, error: plainGoogleError(e.message), detail: String(e.message || e).slice(0, 300), setup: isSetupError(e.message) };
    }
  }

  // 3b. PUSH to Bing & co. (IndexNow): every page not sent before. Getting the key creates it on
  // the site the first time, so it follows the same write gates as other site changes.
  const fresh = urls.filter((u) => !u.indexnowAt);
  if (fresh.length) {
    const killed = (await db.getAppSecret('kill_switch').catch(() => null)) === '1';
    if (site.write_armed === false || killed) {
      status.indexnow = { at: nowIso, ok: false, error: killed ? 'The kill switch is on, so nothing is sent to Bing.' : 'Writing is switched off for this site, so the dashboard can’t set up the Bing key. Turn writing on for this site.' };
    } else {
      let key = null;
      try { key = await wp.request(`${baseUrl}/wp-json/seoagent/v1/indexnow-key`, { method: 'POST', retries: 1, timeoutMs: 15000 }); }
      catch (e) { status.indexnow = { at: nowIso, ok: false, error: /\b404\b|rest_no_route/.test(e.message) ? 'This site needs the Sentinel plugin update (1.23.0) before pages can go to Bing.' : 'Could not get the Bing key from the site: ' + String(e.message).slice(0, 140) }; }
      if (key && key.key) {
        const r = await indexnow.submit(indexnow.normalizeHost(key.keyLocation || baseUrl), key.key, fresh.map((u) => u.url));
        if (r.ok) { for (const u of fresh) u.indexnowAt = nowIso; status.indexnow = { at: nowIso, ok: true, sent: r.submitted }; }
        else status.indexnow = { at: nowIso, ok: false, error: r.error || r.reason || `IndexNow answered ${r.status}` };
      }
    }
  }

  await save();
  return status;
}

// Manual "Check & push now" from the Indexing tab: runs in the background (URL inspection +
// WordPress reads can pass the ~95s request limit on big sites); the tab polls getStatus.
const RUNNING = new Set();
export const isRunning = (siteId) => RUNNING.has(siteId);
export function startRun(site) {
  if (RUNNING.has(site.id)) return { running: true };
  RUNNING.add(site.id);
  runSite(site, { manual: true }).catch((e) => console.error('[indexing]', site.id, e && e.message)).finally(() => RUNNING.delete(site.id));
  return { started: true };
}

export default { runSite, startRun, isRunning, getStatus, plainReason, plainGoogleError, recentUrls };
