// Fails (exit code 1) if BullMQ's Queue, Worker, QueueEvents or FlowProducer can
// be obtained anywhere except the prefix-binding factory.
//
// Why this exists: code review only catches a missing prefix when a human
// happens to read that exact line. This runs the same way every time.
// Plain Node with no dependencies, so it behaves the same locally and in CI.
//
// It controls the IMPORT, not just the construction. Matching the literal text
// "new Queue" is trivially evaded by an alias, a namespace import or require().
// Outside the factory, bullmq may only be imported for types and for classes
// that are not constructors of concern (for example Job).
//
// Limits: static text matching cannot stop deliberate evasion such as building
// the module name in a string. Review still has to cover that.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FACTORY = path.join(ROOT, 'packages', 'shared', 'src', 'bull.ts');
const SCAN_DIRS = ['apps', 'packages'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.git']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts']);
const BANNED = new Set(['Queue', 'Worker', 'QueueEvents', 'FlowProducer']);
const MOD = "['\"]bullmq(?:\\/[^'\"]*)?['\"]";

function walk(dir, files) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), files);
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      files.push(path.join(dir, entry.name));
    }
  }
}

// Blank out comments but keep every newline, so reported line numbers stay exact.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

function bannedNames(specifierList) {
  return specifierList
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !/^type\s/.test(s)) // inline `type Queue` is type-only
    .map((s) => s.split(/\s+as\s+/)[0].trim())
    .filter((name) => BANNED.has(name));
}

function scan(text) {
  const src = stripComments(text);
  const lineOf = (i) => src.slice(0, i).split('\n').length;
  const out = [];
  const add = (index, why) => out.push({ line: lineOf(index), why });

  for (const m of src.matchAll(new RegExp('import\\s+\\*\\s+as\\s+\\w+\\s+from\\s+' + MOD, 'g')))
    add(m.index, 'namespace import of bullmq');

  for (const m of src.matchAll(new RegExp('\\b(?:require|import)\\(\\s*' + MOD + '\\s*\\)', 'g')))
    add(m.index, 'require()/dynamic import of bullmq');

  for (const m of src.matchAll(new RegExp('import\\s+(?!type\\b|\\*|\\{)\\w+\\s*(?:,\\s*\\{[^}]*\\})?\\s+from\\s+' + MOD, 'g')))
    add(m.index, 'default import from bullmq');

  for (const m of src.matchAll(new RegExp('(import|export)\\s+(type\\s+)?\\{([^}]*)\\}\\s+from\\s+' + MOD, 'g'))) {
    if (m[2]) continue; // `import type {...}` / `export type {...}`
    const names = bannedNames(m[3]);
    if (names.length) add(m.index, m[1] + ' of ' + names.join(', ') + ' from bullmq (use import type, or go through the factory)');
  }

  for (const m of src.matchAll(new RegExp('export\\s+\\*\\s+from\\s+' + MOD, 'g')))
    add(m.index, 're-export of all of bullmq');

  for (const m of src.matchAll(/\bnew\s+(Queue|Worker|QueueEvents|FlowProducer)\b/g))
    add(m.index, 'direct constructor: new ' + m[1]);

  return out;
}

module.exports = { scan };

if (require.main === module) {
  if (!fs.existsSync(FACTORY)) {
    console.error('FAIL: factory file not found at ' + path.relative(ROOT, FACTORY));
    process.exit(1);
  }

  const files = [];
  for (const d of SCAN_DIRS) {
    const full = path.join(ROOT, d);
    if (fs.existsSync(full)) walk(full, files);
  }
  if (files.length === 0) {
    console.error('FAIL: scanned zero files, so a pass would mean nothing');
    process.exit(1);
  }

  const violations = [];
  for (const file of files) {
    if (path.resolve(file) === FACTORY) continue;
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    for (const v of scan(fs.readFileSync(file, 'utf8'))) violations.push(rel + ':' + v.line + '  ' + v.why);
  }

  if (violations.length > 0) {
    console.error('FAIL: BullMQ obtained outside packages/shared/src/bull.ts');
    violations.forEach((v) => console.error('  ' + v));
    console.error('Create queues and workers through the factory so the prefix cannot be omitted.');
    process.exit(1);
  }

  console.log('OK: scanned ' + files.length + ' files, bullmq constructors only reachable through the factory');
}
