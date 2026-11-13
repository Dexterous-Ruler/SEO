// GoodFor → Airtable push mapping: a brief's own Content Type / Market lines, the Category the
// table accepts, no "Type of Article" for GoodFor, and competitor pages' type + country.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { briefTypeAndMarket, normalizeCategory } from '../backend-api/airtable.js';
import { marketLabelFromText } from '../backend-api/market.js';
import { categoryFor, writesTypeOfArticle, suggestTypeFor, inferJurisdiction, titleLanguageCountry } from '../backend-api/content-engine.js';

test("a brief's Content Type and Market lines are read, markdown or not", () => {
  assert.deepEqual(briefTypeAndMarket('# Plan\n**Content Type:** Recipe\n**Market:** United States (en-us)\n\nIntro…'), { contentType: 'Recipe', market: 'United States (en-us)' });
  assert.deepEqual(briefTypeAndMarket('- Content type — Ingredient Definition\n- Target market: Italy'), { contentType: 'Ingredient Definition', market: 'Italy' });
  assert.deepEqual(briefTypeAndMarket('Type of article: Post / Guide'), { contentType: 'Post / Guide', market: '' });
  assert.deepEqual(briefTypeAndMarket('Just an outline with no header lines.'), { contentType: '', market: '' });
});

test('content type → Category (Recipe → Recipes, Ingredient Definition → Ingredient Definitions, Post / Guide → Blog)', () => {
  assert.equal(normalizeCategory('Recipe'), 'Recipes');
  assert.equal(normalizeCategory('Ingredient Definition'), 'Ingredient Definitions');
  assert.equal(normalizeCategory('Post / Guide'), 'Blog');
  assert.equal(normalizeCategory('Blog post'), 'Blog');
});

test('a market line → the market label', () => {
  assert.equal(marketLabelFromText('United States (en-us)'), 'United States');
  assert.equal(marketLabelFromText('Italy (it-IT)'), 'Italy');
  assert.equal(marketLabelFromText('UK (English)'), 'United Kingdom');
  assert.equal(marketLabelFromText('US'), 'United States');
  assert.equal(marketLabelFromText('USA'), 'United States');
  assert.equal(marketLabelFromText('fr-CA'), 'Canada');
  assert.equal(marketLabelFromText('United Arab Emirates'), 'UAE');
  assert.equal(marketLabelFromText('Türkiye'), 'Turkey');
  assert.equal(marketLabelFromText('USB-C chargers'), null);
  assert.equal(marketLabelFromText('Global'), null);
});

test("Category is always one of the table's own options; GoodFor rows get no Type of Article", () => {
  const goodfor = ['Blog', 'Ingredient Definitions', 'Recipes'].map((name) => ({ name }));
  assert.equal(categoryFor('Recipes', goodfor), 'Recipes');
  assert.equal(categoryFor('recipe', goodfor), 'Recipes');
  assert.equal(categoryFor('How To Guide', goodfor), 'Blog', 'not a GoodFor option → Blog, never a new option');
  assert.equal(categoryFor('How To Guide', undefined), 'How To Guide', 'unknown table → unchanged');
  assert.equal(writesTypeOfArticle({ name: 'goodfor.app', url: 'https://goodfor.app' }), false);
  assert.equal(writesTypeOfArticle({ name: 'Go Legal AI', url: 'https://go-legal.ai' }), true);
});

test('competitor recipes are typed Recipe in any language (yuka.io)', () => {
  const gf = { name: 'goodfor.app', url: 'https://goodfor.app' };
  assert.equal(suggestTypeFor(gf, 'Crostata Zucca Noci Pecan', 'https://yuka.io/it/ricette/crostata-zucca-noci-pecan/'), 'recipe');
  assert.equal(suggestTypeFor(gf, 'Zucca Al Forno Salsa Allo Yogurt', 'https://yuka.io/it/ricette/zucca-al-forno-salsa-allo-yogurt/'), 'recipe');
  assert.equal(suggestTypeFor(gf, 'Gateau Chocolat Coco', 'https://yuka.io/recettes/gateau-chocolat-coco/'), 'recipe');
  assert.equal(suggestTypeFor(gf, 'Peanut Butter Bites', 'https://yuka.io/en/recipes/peanut-butter-bites/'), 'recipe');
  assert.equal(suggestTypeFor(gf, 'Lobbying Contre Le Nutriscore Et Yuka', 'https://yuka.io/lobbying-contre-le-nutriscore-et-yuka/'), 'blog');
});

test("competitor pages' own country: language folders, language-only sections, the title's language", () => {
  assert.equal(inferJurisdiction('yuka.io', 'https://yuka.io/it/ricette/crostata-zucca-noci-pecan/', 'Crostata Zucca Noci Pecan'), 'Italy');
  assert.equal(inferJurisdiction('yuka.io', 'https://yuka.io/it/lobbying-contro-nutriscore-yuka/', 'Lobbying Contro Nutriscore Yuka'), 'Italy');
  assert.equal(inferJurisdiction('yuka.io', 'https://yuka.io/recettes/aubergines-farcies/', 'Aubergines Farcies'), 'France');
  assert.equal(inferJurisdiction('yuka.io', 'https://yuka.io/lobbying-contre-le-nutriscore-et-yuka/', 'Lobbying Contre Le Nutriscore Et Yuka'), 'France');
  assert.equal(inferJurisdiction('yuka.io', 'https://yuka.io/en/recipes/peanut-butter-bites/', 'Peanut Butter Bites'), 'Not stated', 'English pages stay unknown');
  assert.equal(inferJurisdiction('yuka.io', 'https://yuka.io/livre-blanc-lobbying-nutriscore-yuka/', 'Livre Blanc Lobbying Nutriscore Yuka'), 'Not stated', 'no signal → never guessed');
  // unchanged behaviour
  assert.equal(inferJurisdiction('genieai.co', 'https://genieai.co/en-gb/template/nda', 'NDA'), 'United Kingdom');
  assert.equal(inferJurisdiction('acme.com', 'https://acme.com/it/services/helpdesk', 'IT services'), 'Not stated', 'an IT-services page is not Italian');
  assert.equal(titleLanguageCountry('Pasta al dente guide'), null, 'one borrowed word is not enough');
  assert.equal(titleLanguageCountry('Zucca Al Forno Salsa Allo Yogurt'), 'Italy');
});
