// Translations of the plugin, without needing gettext on the machine.
//
//   node tools/i18n.mjs            check every text of the sources against the .po files, write js_strings.py
//                                  and compile each locale/<lang>/LC_MESSAGES/django.po into django.mo
//   node tools/i18n.mjs --list     print the texts found in the sources, one per line
//
// Texts are found in Python (_('...')), in templates ({% trans "..." %}) and in the script (t('...')).
// The .po files are written by hand; this tool says which texts they lack and which they no longer need.
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(root, 'netbox_room3d');

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!['vendor', '__pycache__', 'migrations', 'locale'].includes(name)) walk(path, files);
    } else {
      files.push(path);
    }
  }
  return files;
}

const unescape = (text) => text.replace(/\\(['"\\])/g, '$1');

// --- extraction ----------------------------------------------------------------------------------

const found = new Map();   // text -> first place seen
const scriptTexts = [];
const add = (text, file) => { if (!found.has(text)) found.set(text, relative(root, file).replace(/\\/g, '/')); };

for (const file of walk(packageDir)) {
  if (file.endsWith('js_strings.py')) continue;
  const source = readFileSync(file, 'utf8');
  if (file.endsWith('.py')) {
    for (const match of source.matchAll(/(?<![\w.])_\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g)) add(unescape(match[2]), file);
  } else if (file.endsWith('.html')) {
    for (const match of source.matchAll(/\{%\s*trans\s+(['"])((?:\\.|(?!\1)[^\\])*)\1\s*%\}/g)) add(unescape(match[2]), file);
  } else if (file.endsWith('.js')) {
    const texts = [];
    for (const match of source.matchAll(/(?<![\w.$])t\(\s*'((?:\\.|[^'\\])*)'/g)) texts.push(match[1]);
    // Plurals: tn(n, 'singular', 'plural', ...)
    for (const match of source.matchAll(/(?<![\w.$])tn\(\s*[^,]+?,\s*'((?:\\.|[^'\\])*)'\s*,\s*'((?:\\.|[^'\\])*)'/g)) {
      texts.push(match[1], match[2]);
    }
    for (const raw of texts) {
      const text = unescape(raw);
      add(text, file);
      if (!scriptTexts.includes(text)) scriptTexts.push(text);
    }
  }
}

if (process.argv.includes('--list')) {
  for (const [text, file] of found) console.log(`${file}\t${text}`);
  process.exit(0);
}

// --- texts of the script, handed to the page by the server -----------------------------------------

const python = (text) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
writeFileSync(join(packageDir, 'js_strings.py'), [
  '"""',
  'Texts of the script of the 3D view (static/netbox_room3d/room3d.js). The view translates them and hands',
  'them to the page, where t() looks them up. Written by tools/i18n.mjs: do not edit by hand.',
  '"""',
  'JS_STRINGS = (',
  ...scriptTexts.map((text) => `    ${python(text)},`),
  ')',
  '',
].join('\n'));
console.log(`js_strings.py: ${scriptTexts.length} texts`);

// --- .po -> .mo ------------------------------------------------------------------------------------

function parsePo(text) {
  const entries = new Map();
  let id = null, str = null, target = null;
  const flush = () => { if (id !== null) entries.set(id, str ?? ''); id = str = target = null; };
  const literal = (part) => JSON.parse(part);   // .po strings are C strings; the JSON reading is close enough
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('msgid ')) { flush(); id = literal(line.slice(6)); target = 'id'; }
    else if (line.startsWith('msgstr ')) { str = literal(line.slice(7)); target = 'str'; }
    else if (line.startsWith('"')) { if (target === 'id') id += literal(line); else if (target === 'str') str += literal(line); }
    else if (!line || line.startsWith('#')) { if (!line) flush(); }
  }
  flush();
  return entries;
}

function compileMo(entries) {
  const pairs = [...entries].filter(([id, str]) => id === '' || str)
    .map(([id, str]) => [Buffer.from(id, 'utf8'), Buffer.from(str, 'utf8')])
    .sort((a, b) => Buffer.compare(a[0], b[0]));
  const count = pairs.length;
  const header = 28, tables = count * 16;
  let offset = header + tables;
  const idTable = [], strTable = [], blobs = [];
  for (const [id] of pairs) { idTable.push([id.length, offset]); blobs.push(id, Buffer.from([0])); offset += id.length + 1; }
  for (const [, str] of pairs) { strTable.push([str.length, offset]); blobs.push(str, Buffer.from([0])); offset += str.length + 1; }
  const out = Buffer.alloc(header + tables);
  out.writeUInt32LE(0x950412de, 0);
  out.writeUInt32LE(0, 4);
  out.writeUInt32LE(count, 8);
  out.writeUInt32LE(header, 12);
  out.writeUInt32LE(header + count * 8, 16);
  out.writeUInt32LE(0, 20);
  out.writeUInt32LE(offset, 24);
  [...idTable, ...strTable].forEach(([length, position], index) => {
    out.writeUInt32LE(length, header + index * 8);
    out.writeUInt32LE(position, header + index * 8 + 4);
  });
  return Buffer.concat([out, ...blobs]);
}

let problems = 0;
const localeDir = join(packageDir, 'locale');
for (const language of existsSync(localeDir) ? readdirSync(localeDir) : []) {
  const po = join(localeDir, language, 'LC_MESSAGES', 'django.po');
  if (!existsSync(po)) continue;
  const entries = parsePo(readFileSync(po, 'utf8'));
  const missing = [...found.keys()].filter((text) => !entries.get(text));
  const unused = [...entries.keys()].filter((text) => text && !found.has(text));
  for (const text of missing) console.log(`${language}: MISSING  ${JSON.stringify(text)}   (${found.get(text)})`);
  for (const text of unused) console.log(`${language}: unused   ${JSON.stringify(text)}`);
  // A translation must keep the {placeholders} of its text
  for (const [id, str] of entries) {
    const names = (text) => (text.match(/\{\w*\}/g) || []).sort().join();
    if (id && str && names(id) !== names(str)) {
      console.log(`${language}: PLACEHOLDERS differ in ${JSON.stringify(id)}`);
      problems += 1;
    }
  }
  problems += missing.length;
  writeFileSync(join(localeDir, language, 'LC_MESSAGES', 'django.mo'), compileMo(entries));
  console.log(`${language}: ${[...entries].filter(([id, str]) => id && str).length} translations compiled`);
}
process.exit(problems ? 1 : 0);
