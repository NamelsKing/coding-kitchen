import test from 'node:test';
import assert from 'node:assert/strict';
import { terminalText } from '../src/harness.js';

test('terminal sanitization preserves ordinary Unicode, tabs and line feeds', () => {
  const text = 'plain café 🥘\tcolumn\nnext line';
  assert.equal(terminalText(text), text);
  assert.equal(terminalText('a\x00\x08\r\x7f\x85\u202e\u2066b'), 'ab');
});

test('terminal sanitization strips CSI, OSC hyperlinks and both OSC terminators', () => {
  assert.equal(terminalText('a\x1b[31mred\x1b[0m\x1b[2Jb'), 'aredb');
  assert.equal(terminalText('a\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\b'), 'alinkb');
  assert.equal(terminalText('a\x1b]0;title\x07b'), 'ab');
  assert.equal(terminalText('a\x9d8;;https://example.com\x9clink\x9d8;;\x9c\x9b31mb'), 'alinkb');
});

test('unterminated and repeated OSC prefixes are consumed in one scan', { timeout: 2000 }, () => {
  assert.equal(terminalText('prefix\x1b]untrusted payload'), 'prefix');
  assert.equal(terminalText('prefix' + '\x1b]'.repeat(32768)), 'prefix');
  assert.equal(terminalText('a' + '\x1b]'.repeat(32768) + '\x07b'), 'ab');
  assert.equal(terminalText('a\x1b[31\nnormal'), 'a\nnormal');
  assert.equal(terminalText('a\x1b['), 'a');
});
