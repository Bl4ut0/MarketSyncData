// ============================================================================
// Test Suite: CurseForge description translations for the MarketSync Data packs
// Every docs/curseforge-descriptions/<locale>.json must define the same fields
// as the English file, use its own locale code as the file name, and stay
// within CurseForge's summary length.
// ============================================================================

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const DIR = path.resolve(__dirname, '..', 'docs', 'curseforge-descriptions');
const REFERENCE = 'enUS';
const REQUIRED_FIELDS = ['locale', 'language', 'name', 'summary', 'description'];
const SUMMARY_MAX = 250;

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
assert.ok(files.includes(`${REFERENCE}.json`), `${REFERENCE}.json is the reference and must exist`);

const docs = {};
for (const file of files) {
  const code = file.replace(/\.json$/, '');
  const doc = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
  docs[code] = doc;

  assert.strictEqual(doc.locale, code, `${file}: locale field must match the file name`);
  for (const field of REQUIRED_FIELDS) {
    assert.ok(typeof doc[field] === 'string' && doc[field].trim().length > 0, `${file}: ${field} is missing or empty`);
  }
  assert.ok(doc.summary.length <= SUMMARY_MAX, `${file}: summary is ${doc.summary.length} characters (max ${SUMMARY_MAX})`);
  assert.deepStrictEqual(Object.keys(doc).sort(), [...REQUIRED_FIELDS].sort(), `${file}: unexpected or missing fields`);
}

const referenceFields = Object.keys(docs[REFERENCE]).sort();
for (const code of Object.keys(docs)) {
  assert.deepStrictEqual(Object.keys(docs[code]).sort(), referenceFields, `${code}.json must have the same fields as ${REFERENCE}.json`);
}

// The description text must keep the paragraph structure of the English text.
const englishParagraphs = docs[REFERENCE].description.split('\n\n').length;
for (const code of Object.keys(docs)) {
  const paragraphs = docs[code].description.split('\n\n').length;
  assert.strictEqual(paragraphs, englishParagraphs, `${code}.json has ${paragraphs} paragraphs, English has ${englishParagraphs}`);
}

console.log(`PASS CurseForge descriptions: ${files.length} languages, all with the English fields`);
