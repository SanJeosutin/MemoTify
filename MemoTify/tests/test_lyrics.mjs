// Pure LRC parsing / lookup tests. Run: node tests/test_lyrics.mjs
import assert from 'node:assert/strict';
import { parseTimeMs, parseLrc, indexAt, holdFor } from '../phone-plugin/lyrics.js';

let pass = 0;
const it = (name, fn) => {
  try { fn(); pass++; console.log(`ok   - ${name}`); }
  catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1; }
};

it('parses mm:ss.xx past the first minute (minutes multiply, not concatenate)', () => {
  assert.equal(parseTimeMs('00:12.50'), 12500);
  assert.equal(parseTimeMs('02:03.10'), 123100);
  assert.equal(parseTimeMs('10:00'), 600000);
});

it('parseTimeMs returns null on garbage', () => {
  assert.equal(parseTimeMs('banana'), null);
  assert.equal(parseTimeMs(''), null);
  assert.equal(parseTimeMs(null), null);
});

it('parses an LRC body into sorted {t,text} lines', () => {
  const lines = parseLrc('[00:12.50]second\n[00:01.00]first\n[00:20.00]third');
  assert.deepEqual(lines.map((l) => l.t), [1000, 12500, 20000]);
  assert.equal(lines[0].text, 'first');
});

it('ignores metadata tags and blank timestamps keep an empty text', () => {
  const lines = parseLrc('[ar:Queen]\n[00:01.00]\n[00:02.00]hey');
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, '');
  assert.equal(lines[1].text, 'hey');
});

it('supports several timestamps on one line', () => {
  const lines = parseLrc('[00:01.00][00:05.00]la la');
  assert.deepEqual(lines.map((l) => l.t), [1000, 5000]);
  assert.equal(lines[1].text, 'la la');
});

it('indexAt finds the active line and returns -1 before the first', () => {
  const l = parseLrc('[00:01.00]a\n[00:05.00]b\n[00:09.00]c');
  assert.equal(indexAt(l, 0), -1);
  assert.equal(indexAt(l, 1000), 0);
  assert.equal(indexAt(l, 4999), 0);
  assert.equal(indexAt(l, 5000), 1);
  assert.equal(indexAt(l, 999999), 2);
  assert.equal(indexAt([], 10), -1);
});

it('holdFor measures to the next line, then to the track end', () => {
  const l = parseLrc('[00:01.00]a\n[00:05.00]b');
  assert.equal(holdFor(l, 0, 1000, 60000), 4000);
  assert.equal(holdFor(l, 1, 5000, 60000), 55000);
  assert.equal(holdFor(l, -1, 0, 60000), 0);
});

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);
