// Markets → DataForSEO codes, and the "Target Market" every Article Writer row carries for the
// n8n writers' Locale node (GoodFor). The 50 labels must match that node and the Airtable select.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COUNTRIES, countryFor, locale } from '../backend-api/dataforseo.js';
import { marketFor, targetMarketFor, TARGET_MARKETS } from '../backend-api/market.js';
import { mapArticleBrief, mapGapBriefs, fitChoice, marketColumns } from '../backend-api/airtable.js';
import { jurisdictionOptionsFor } from '../backend-api/content-engine.js';
import { tavilyCountry } from '../backend-api/tavily.js';

test('markets: 48 countries, each with DataForSEO location + language codes', () => {
  assert.equal(COUNTRIES.length, 48);
  assert.equal(new Set(COUNTRIES.map((c) => c.db)).size, 48, 'db codes are unique');
  for (const c of COUNTRIES) {
    assert.ok(Number.isInteger(c.location_code) && c.location_code > 2000, `${c.db} location_code`);
    assert.match(c.language_code, /^[a-z]{2}(-[A-Z]{2})?$/, `${c.db} language_code`);
    assert.ok(c.label && c.language_name && c.currency, `${c.db} label/language/currency`);
  }
  // requests send codes, never the names DataForSEO spells differently
  assert.deepEqual(locale('tr'), { location_code: 2792, language_code: 'tr' });   // Labs: "Turkiye"
  assert.deepEqual(locale('no'), { location_code: 2578, language_code: 'nb' });   // Labs: "Norwegian (Bokmål)"
  assert.deepEqual(locale('nope'), { location_code: 2826, language_code: 'en' }, 'unknown → UK');
});

test('target market: all 50 writer options are reachable, and only those', () => {
  assert.equal(TARGET_MARKETS.length, 50);
  assert.equal(new Set(TARGET_MARKETS).size, 50);
  const reached = new Set(COUNTRIES.map((c) => marketFor(c.db).targetMarket));
  assert.equal(reached.size, 48, 'one default option per country');
  reached.add(targetMarketFor({ db: 'ca', country: 'Canada', language: 'French' }));
  reached.add(targetMarketFor({ db: 'be', country: 'Belgium', language: 'French' }));
  assert.deepEqual([...reached].sort(), [...TARGET_MARKETS].sort());
});

test('target market: UAE is English, whatever language it is handed', () => {
  const ae = marketFor('ae');
  assert.equal(ae.language, 'English');
  assert.equal(ae.targetMarket, 'UAE (English)');
  assert.equal(countryFor('ae').language_code, 'en');
  assert.equal(targetMarketFor({ db: 'ae', country: 'UAE', language: 'Arabic' }), 'UAE (English)');
  assert.equal(targetMarketFor({ db: null, country: 'United Arab Emirates', language: 'English' }), 'UAE (English)');
});

test('target market: language variants, aliases and unknowns', () => {
  assert.equal(targetMarketFor(marketFor('ca')), 'Canada (English)');
  assert.equal(targetMarketFor({ db: 'ca', language: 'French' }), 'Canada (French)');
  assert.equal(targetMarketFor(marketFor('be')), 'Belgium (Dutch)');
  assert.equal(targetMarketFor({ db: 'ch', language: 'French' }), 'Switzerland (German)', 'no Swiss-French option → default');
  assert.equal(marketFor('tw').targetMarket, 'Taiwan (Traditional Chinese)');
  assert.equal(marketFor('no').targetMarket, 'Norway (Norwegian)');
  assert.equal(targetMarketFor({ db: null, country: 'Czech Republic' }), 'Czechia (Czech)');
  assert.equal(targetMarketFor({ db: null, country: 'Atlantis' }), '', 'unknown country → blank (n8n falls back)');
  assert.equal(marketFor('uk').targetMarket, 'UK (English)');
  assert.equal(marketFor(undefined).targetMarket, 'UK (English)');
});

test('China: real market now, same language go-legal.ai expects, Singapore keyword data', () => {
  const cn = marketFor('cn');
  assert.equal(cn.country, 'China');
  assert.equal(cn.language, 'Chinese (Simplified)');
  assert.equal(cn.targetMarket, 'China (Chinese)');
  assert.equal(cn.geo, 'CN');
  assert.deepEqual(locale('cn'), { location_code: 2702, language_code: 'zh-CN' });
  assert.ok(countryFor('cn').note, 'picker explains where China keyword data comes from');
});

test('go-legal.ai still gets exactly its 16 writer jurisdictions', () => {
  const opts = jurisdictionOptionsFor({ name: 'Go Legal AI', url: 'https://go-legal.ai' });
  assert.equal(opts.length, 16);
  assert.equal(new Set(opts.map((o) => o.label)).size, 16);
  assert.equal(opts.find((o) => o.label === 'China').language, 'Chinese (Simplified)');
  assert.equal(jurisdictionOptionsFor({ name: 'GoodFor', url: 'https://goodfor.app' }).length, 48);
});

test('writer rows carry Jurisdiction + Language + Target Market', () => {
  const fr = mapArticleBrief({ primaryKeyword: 'ratatouille' }, { title: 'Ratatouille facile' }, 'Content Brief', null, 'Recipes', marketFor('fr'));
  assert.equal(fr.Jurisdiction, 'France');
  assert.equal(fr.Language, 'French');
  assert.equal(fr['Target Market'], 'France (French)');
  // a table without the column never gets it
  const fs = new Set(['Title', 'Keyword', 'Jurisdiction', 'Language']);
  const noTm = mapArticleBrief({ primaryKeyword: 'nda' }, { title: 'NDA guide' }, null, fs, 'Blog', marketFor('uk'));
  assert.equal(noTm['Target Market'], undefined);
  assert.equal(noTm.Jurisdiction, 'United Kingdom');
  const [gap] = mapGapBriefs([{ keyword: 'aspartame' }], 'Content Brief', 'Blog', marketFor('ae'));
  assert.equal(gap['Target Market'], 'UAE (English)');
  assert.equal(gap.Language, 'English');
  assert.deepEqual(marketColumns(null), {});
});

test('tavilyCountry: the three labels Tavily rejects are mapped (or dropped), the rest pass through', () => {
  assert.equal(tavilyCountry('UAE'), 'united arab emirates');
  assert.equal(tavilyCountry('Czechia'), 'czech republic');
  assert.equal(tavilyCountry('Hong Kong'), null, 'Tavily has no Hong Kong → no country bias rather than a 400');
  assert.equal(tavilyCountry('France'), 'France');
  assert.equal(tavilyCountry(''), 'United Kingdom');
  assert.equal(tavilyCountry(undefined), 'United Kingdom');
});

test('fitChoice: a select column only ever gets one of its own options', () => {
  const select = { name: 'Target Market', type: 'singleSelect', options: [{ name: 'UK (English)' }, { name: 'France (French)' }] };
  assert.equal(fitChoice('France (French)', select), 'France (French)');
  assert.equal(fitChoice('france (french)', select), 'France (French)', 'case-insensitive');
  assert.equal(fitChoice('Spain (Spanish)', select), null, 'not an option → dropped, never invented');
  assert.equal(fitChoice('Spain (Spanish)', { name: 'Target Market', type: 'singleLineText' }), 'Spain (Spanish)', 'text column → as-is');
  assert.equal(fitChoice('', select), null);
});
