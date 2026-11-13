// ===========================================================================
// Per-site target market. A site's `semrush_db` (the country selector already in
// the UI) is the single source of truth for which country its content, research
// and keyword data target — so go-legal.ai can be UK while goodfor.app (or any
// other project) targets the US/AU/etc. Turns a db code into everything the
// research + LLM layers need: a scope clause, a geo code, spelling/currency, and
// preferred authority domains. Defaults to the UK when unset (back-compat).
// ===========================================================================
import { COUNTRIES, countryFor } from './dataforseo.js';
import { UK } from './uk.js';

// db code → Perplexity/Tavily user_location ISO-3166 country code.
const GEO = {
  uk: 'GB', us: 'US', ca: 'CA', au: 'AU', ie: 'IE', nz: 'NZ', in: 'IN',
  ae: 'AE', za: 'ZA', sg: 'SG', de: 'DE', fr: 'FR', es: 'ES', it: 'IT', nl: 'NL',
  se: 'SE', no: 'NO', dk: 'DK', fi: 'FI', pl: 'PL', pt: 'PT', ch: 'CH', at: 'AT',
  tr: 'TR', br: 'BR', mx: 'MX', co: 'CO', ar: 'AR', jp: 'JP', hk: 'HK', my: 'MY',
  ph: 'PH', pk: 'PK', sa: 'SA', ng: 'NG',
  be: 'BE', gr: 'GR', cz: 'CZ', eg: 'EG', kr: 'KR', tw: 'TW', cn: 'CN', id: 'ID',
  th: 'TH', vn: 'VN', cl: 'CL', ke: 'KE', gh: 'GH',
};

// ── Target Market ───────────────────────────────────────────────────────────
// The n8n writers' "Locale" node (GoodFor's Blog/Definition/Recipe flows) keys the article's
// language, spelling, units, currency, retailers, regulators, labelling rules and App Store /
// Google Play links off the row's "Target Market", and falls back to UK when it's empty or
// unknown. These are its 50 options, EXACTLY as written in that node and in the Airtable
// single-select (Article Writer → Target Market). Keep them in step with both.
export const TARGET_MARKETS = [
  'UK (English)', 'US (English)', 'Australia (English)', 'India (English)', 'Spain (Spanish)',
  'Mexico (Spanish)', 'France (French)', 'Germany (German)', 'Italy (Italian)', 'Brazil (Portuguese)',
  'Netherlands (Dutch)', 'UAE (English)', 'Canada (English)', 'Canada (French)', 'Ireland (English)',
  'New Zealand (English)', 'Singapore (English)', 'South Africa (English)', 'Portugal (Portuguese)', 'Switzerland (German)',
  'Austria (German)', 'Saudi Arabia (Arabic)', 'Egypt (Arabic)', 'Belgium (French)', 'Belgium (Dutch)',
  'Sweden (Swedish)', 'Norway (Norwegian)', 'Denmark (Danish)', 'Finland (Finnish)', 'Poland (Polish)',
  'Turkey (Turkish)', 'Greece (Greek)', 'Czechia (Czech)', 'Japan (Japanese)', 'South Korea (Korean)',
  'Taiwan (Traditional Chinese)', 'Indonesia (Indonesian)', 'Thailand (Thai)', 'Vietnam (Vietnamese)', 'Argentina (Spanish)',
  'Colombia (Spanish)', 'Chile (Spanish)', 'Kenya (English)', 'Ghana (English)', 'Pakistan (English)',
  'China (Chinese)', 'Hong Kong (English)', 'Malaysia (English)', 'Philippines (English)', 'Nigeria (English)',
];
// Each Sentinel market's Target Market. Canada and Belgium have a second language option,
// reached when the market's language says so (Canada + French → "Canada (French)").
// UAE is "UAE (English)": the writer has no Arabic UAE option, and n8n treats
// "UAE (Arabic)" as UAE (English) too.
const TARGET_MARKET_BY_DB = {
  uk: 'UK (English)', us: 'US (English)', ca: 'Canada (English)', au: 'Australia (English)',
  ie: 'Ireland (English)', nz: 'New Zealand (English)', in: 'India (English)', ae: 'UAE (English)',
  za: 'South Africa (English)', sg: 'Singapore (English)', de: 'Germany (German)', fr: 'France (French)',
  es: 'Spain (Spanish)', it: 'Italy (Italian)', nl: 'Netherlands (Dutch)', se: 'Sweden (Swedish)',
  no: 'Norway (Norwegian)', dk: 'Denmark (Danish)', fi: 'Finland (Finnish)', pl: 'Poland (Polish)',
  pt: 'Portugal (Portuguese)', ch: 'Switzerland (German)', at: 'Austria (German)', tr: 'Turkey (Turkish)',
  br: 'Brazil (Portuguese)', mx: 'Mexico (Spanish)', co: 'Colombia (Spanish)', ar: 'Argentina (Spanish)',
  jp: 'Japan (Japanese)', hk: 'Hong Kong (English)', my: 'Malaysia (English)', ph: 'Philippines (English)',
  pk: 'Pakistan (English)', sa: 'Saudi Arabia (Arabic)', ng: 'Nigeria (English)',
  be: 'Belgium (Dutch)', gr: 'Greece (Greek)', cz: 'Czechia (Czech)', eg: 'Egypt (Arabic)',
  kr: 'South Korea (Korean)', tw: 'Taiwan (Traditional Chinese)', cn: 'China (Chinese)', id: 'Indonesia (Indonesian)',
  th: 'Thailand (Thai)', vn: 'Vietnam (Vietnamese)', cl: 'Chile (Spanish)', ke: 'Kenya (English)', gh: 'Ghana (English)',
};
// Language names as the Target Market labels word them.
const TM_LANG = {
  'chinese (simplified)': 'Chinese', 'simplified chinese': 'Chinese',
  'chinese (traditional)': 'Traditional Chinese', 'norwegian (bokmål)': 'Norwegian', 'norwegian (bokmal)': 'Norwegian',
};
// Country names that aren't a market's label but mean it (a Jurisdiction cell typed by hand,
// or DataForSEO's own spelling).
const NAME_ALIASES = {
  uk: 'uk', 'great britain': 'uk', britain: 'uk', england: 'uk', scotland: 'uk', wales: 'uk', 'northern ireland': 'uk',
  us: 'us', usa: 'us', 'united states of america': 'us', america: 'us',
  'czech republic': 'cz', 'türkiye': 'tr', turkiye: 'tr', korea: 'kr', 'republic of korea': 'kr', 'viet nam': 'vn',
};
const DB_BY_NAME = (() => {
  const m = new Map();
  for (const c of COUNTRIES) { m.set(c.label.toLowerCase(), c.db); m.set(String(c.location_name).toLowerCase(), c.db); }
  for (const [name, db] of Object.entries(NAME_ALIASES)) m.set(name, db);
  return m;
})();
const baseOf = (label) => String(label).replace(/\s*\([^)]*\)\s*$/, '');

// The country named in free text — a brief's "Market: United States (en-us)" line, "UK (English)",
// "it-IT", "Italy" — as Sentinel's market label ("United States", "United Kingdom", "UAE"…), or
// null when there is none ("Global", "International").
const labelOfDb = (db) => { const c = COUNTRIES.find((x) => x.db === db); return c ? c.label : null; };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function marketLabelFromText(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const loc = s.match(/\b([a-z]{2})[-_]([a-z]{2})\b/i);                 // en-us, it_IT, fr-CA → the country half
  if (loc) { const cc = loc[2].toLowerCase(); const hit = labelOfDb(cc === 'gb' ? 'uk' : cc); if (hit) return hit; }
  if (/\bU\.?K\.?\b|\bGreat Britain\b|\bBritain\b|\bEngland\b/.test(s)) return labelOfDb('uk');
  if (/\bUAE\b/i.test(s)) return labelOfDb('ae');
  if (/\bU\.?S\.?(A\.?)?(?![A-Za-z])/.test(s)) return labelOfDb('us');   // "US", "USA", "U.S." (capitals only; not "USB")
  const low = s.toLowerCase();
  const names = [...DB_BY_NAME.entries()].filter(([n]) => n.length > 3).sort((a, b) => b[0].length - a[0].length);
  for (const [n, db] of names) if (new RegExp(`(^|[^a-z])${esc(n)}([^a-z]|$)`).test(low)) return labelOfDb(db);
  return null;
}

// A market ({db, country, language}) → its Target Market option, or '' when the country isn't
// one the writers know (the row then carries Jurisdiction + Language only, and n8n falls back
// to those). A language the country has its own option for picks it; otherwise the country's
// default option.
export function targetMarketFor(market) {
  if (!market) return '';
  let db = String(market.db || '').toLowerCase();
  if (!TARGET_MARKET_BY_DB[db]) db = DB_BY_NAME.get(String(market.country || '').trim().toLowerCase()) || '';
  const def = TARGET_MARKET_BY_DB[db];
  if (!def) return '';
  const raw = String(market.language || '').trim();
  const lang = TM_LANG[raw.toLowerCase()] || raw;
  const want = `${baseOf(def)} (${lang})`.toLowerCase();
  return (lang && TARGET_MARKETS.find((t) => t.toLowerCase() === want)) || def;
}

export function marketFor(db) {
  const code = String(db || 'uk').toLowerCase();
  const c = countryFor(code);                       // {db,label,location_name,language_name,currency,…}
  const isEnglish = /English/i.test(c.language_name || '');
  const spelling = isEnglish ? `${c.label} English spelling` : `${c.language_name} (the market's language)`;
  return {
    db: code,
    country: c.label,
    language: c.language_name,
    currency: c.currency,
    geo: GEO[code] || 'GB',
    targetMarket: targetMarketFor({ db: c.db, country: c.label, language: c.language_name }),
    // Only the UK has a curated authority-domain list; other markets search broadly
    // (the scope clause + geo lock still target the right country).
    preferDomains: code === 'uk' ? UK.preferDomains : [],
    scope: `STRICT ${String(c.label).toUpperCase()} SCOPE: Target a ${c.label} audience exclusively. Write in ${spelling}. Reference ${c.label} law, regulations, institutions, agencies, prices (in ${c.currency}) and official ${c.label} sources. Exclude other-country information unless explicitly comparing to ${c.label}.`,
  };
}

export default { marketFor, targetMarketFor, marketLabelFromText, TARGET_MARKETS };
