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
  assert.ok(maximum <= 1024, `unbounded wrap: ${maximum}`);
  assert.ok(work < 32_768 * 1025, `repeated full-response work: ${work}`);
  const before = work; for (let n = 0; n < 20; n++) doc.window(80, 3, n);
  assert.equal(work, before, 'scrolling does not reflow unchanged text');
  doc.window(40, 3); assert.ok(work - before <= 32_768, 'resize reflows once');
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
