import test from 'node:test';
import assert from 'node:assert/strict';
import { ResponseDocument, taskResponse, appendTaskText } from '../src/response-view.js';
import type { Task } from '../src/tasks.js';

test('growing response reflows only bounded pages, including a newline-free response', () => {
  let work = 0, maximum = 0;
  const doc = new ResponseDocument('', (text, width) => {
    work += text.length; maximum = Math.max(maximum, text.length);
    return text.match(new RegExp(`.{1,${width}}`, 'gu')) ?? [''];
  });
  for (let n = 0; n < 32_768; n++) { doc.append('a'); doc.window(80, 3); }
  assert.equal(doc.text(), 'a'.repeat(32_768));
  assert.ok(maximum <= 1104, `unbounded wrap: ${maximum}`);
  assert.ok(work < 32_768 * 1105, `repeated full-response work: ${work}`);
  const before = work; for (let n = 0; n < 20; n++) doc.window(80, 3, n);
  assert.equal(work, before, 'scrolling does not reflow unchanged text');
  doc.window(40, 3); assert.ok(work - before <= 32_768 + 80 * 32, 'resize reflows once');
});

test('response pages preserve every character, Unicode, line breaks and both scroll ends', () => {
  const source = 'first\n' + 'x\n'.repeat(900) + '😸'.repeat(1024) + '\nlast';
  const doc = new ResponseDocument('');
  for (let n = 0; n < source.length; n += 73) doc.append(source.slice(n, n + 73));
  assert.equal(doc.text(), source);
  const end = doc.window(40, 2); assert.match(end.text, /last$/);
  assert.match(doc.window(40, 2, end.maximum).text, /^first\n/);
  assert.ok(!doc.window(40, 2000).text.includes('\ufffd'));
});

test('selected response follows sanitized engine appends and rebuilds after replacement or stage change', () => {
  const task = { text: 'first\x1b[31m', stage: 1 } as Task;
  const document = taskResponse(task); assert.equal(document.text(), '\n\nStage 1\nfirst');
  appendTaskText(task, ' second'); assert.equal(taskResponse(task), document);
  assert.equal(document.text(), '\n\nStage 1\nfirst second');
  task.text = 'replacement\x1b]0;hidden\x07';
  const replacement = taskResponse(task); assert.notEqual(replacement, document);
  assert.equal(replacement.text(), '\n\nStage 1\nreplacement');
  task.stage = 2; assert.notEqual(taskResponse(task), replacement);
  const other = { text: 'other' } as Task; taskResponse(other);
  appendTaskText(task, ' done'); assert.equal(taskResponse(task).text(), '\n\nStage 2\nreplacement done');
});

test('synthetic pages retain the unfinished display line and graphemes across boundaries', () => {
  const doc = new ResponseDocument('a'.repeat(1040));
  assert.equal(doc.window(80, 50).maximum, 0);
  const lines = doc.window(80, 50).text.split('\n');
  assert.equal(lines.length, 13); assert.ok(lines.every(line => line.length === 80));
  const unicode = new ResponseDocument('a'.repeat(1023) + '👩‍💻' + 'e\u0301'.repeat(20));
  assert.ok(unicode.window(80, 100).text.includes('👩‍💻'));
  assert.ok(!unicode.window(80, 100).text.includes('👩\n'));
  const hostile = new ResponseDocument('a' + '\u0301'.repeat(32768));
  assert.ok(hostile.window(80, 3).text.length < 4096);
  assert.equal(hostile.text().length, 32769);
});

test('tabs and separate zero-width graphemes cannot accumulate an unbounded display carry', () => {
  for (const token of ['\t', '\u200b', 'x' + '\u0301'.repeat(700)]) {
    const doc = new ResponseDocument('');
    for (let n = 0; n < 400; n++) { doc.append(token.repeat(8)); assert.ok(doc.window(80, 2).text.length <= 8193); }
    assert.equal(doc.text(), token.repeat(3200));
  }
  assert.equal(new ResponseDocument('a\tb').window(80, 2).text, 'a       b');
});
