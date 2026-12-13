// Tests for the guard in check-bull-constructors.js. Plain Node, no
// dependencies: run with `node --test scripts/check-bull-constructors.test.js`.
// Each "flags" case is a way someone could get a BullMQ constructor without
// going through the factory. Each "allows" case is legitimate code that must
// keep passing.

const test = require('node:test');
const assert = require('node:assert');
const { scan } = require('./check-bull-constructors.js');

const flags = {
  'named import': "import { Queue } from 'bullmq';",
  'aliased import': "import { Worker as W } from 'bullmq';",
  'no-space named import': "import {Queue} from 'bullmq';",
  'multiline named import': "import {\n  Job,\n  Queue,\n} from 'bullmq';",
  'inline type plus a real Worker': "import { type Queue, Worker } from 'bullmq';",
  'namespace import': "import * as bq from 'bullmq';",
  'default import': "import bullmq from 'bullmq';",
  'deep path import': "import { Queue } from 'bullmq/dist/esm/classes/queue';",
  require: "const m = require('bullmq');",
  'require with backticks': 'const m = require(`bullmq`);',
  'dynamic import with backticks': 'const m = await import(`bullmq`);',
  'TS import = require': "import bq = require('bullmq');",
  'named re-export': "export { Queue } from 'bullmq';",
  're-export all': "export * from 'bullmq';",
  're-export all as namespace': "export * as bq from 'bullmq';",
  'direct constructor': "const q = new Queue('a');",
  'constructor after a // inside a string': "const u = 'http://x'; const q = new Queue('a');",
  'constructor after a // inside a template': 'const u = `http://x`; const q = new Queue(\'a\');',
  'second factory with a hardcoded prefix': "const f = createBullFactory('bull');",
  'aliased factory import': "import { createBullFactory as make } from 'shared';"
};

const allows = {
  'type-only import': "import type { Queue } from 'bullmq';",
  'inline type import with Job': "import { type Queue, Job } from 'bullmq';",
  'Job only': "import { Job } from 'bullmq';",
  "Node's worker_threads Worker": "import { Worker } from 'worker_threads';\nconst w = new Worker('./x.js');",
  'constructor inside a line comment': "// const q = new Queue('a');",
  'constructor inside a block comment': "/* new Worker('a') */ const x = 1;",
  'factory call': "const q = bull.createQueue('a', { connection });"
};

for (const [name, src] of Object.entries(flags)) {
  test('flags: ' + name, () => {
    assert.ok(scan(src, 'apps/api/src/example.ts').length > 0, 'expected a violation');
  });
}

for (const [name, src] of Object.entries(allows)) {
  test('allows: ' + name, () => {
    assert.deepStrictEqual(scan(src, 'apps/api/src/example.ts'), []);
  });
}

test('allows createBullFactory in an app bull.ts', () => {
  const src = "import { createBullFactory } from 'shared';\nexport const bull = createBullFactory(config.bullPrefix);";
  assert.deepStrictEqual(scan(src, 'apps/worker/src/bull.ts'), []);
});

test('reports the right line number after a multi-line comment', () => {
  const src = "/*\n line 2\n*/\nconst q = new Queue('a');";
  assert.deepStrictEqual(scan(src, 'apps/api/src/example.ts').map((v) => v.line), [4]);
});
