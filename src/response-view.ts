import stringWidth from 'string-width';
import { terminalText } from './harness.js';
import type { Task } from './tasks.js';

export interface OutputWindow { text: string; maximum: number; range: string }
const PAGE = 1024;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function wrapPlain(text: string, columns: number): string[] {
  const lines: string[] = [], row: string[] = []; let width = 0, units = 0;
  const flush = () => { lines.push(row.join('')); row.length = 0; width = 0; units = 0; };
  const add = (value: string, size: number) => {
    if (row.length && (width + size > columns || units + value.length > 4096)) flush();
    row.push(value); width += size; units += value.length;
  };
  for (const { segment } of graphemes.segment(text)) {
    if (segment === '\n') { flush(); continue; }
    if (segment === '\t') { const spaces = 8 - width % 8; for (let n = 0; n < spaces; n++) add(' ', 1); continue; }
    // Bound display storage independently of measured columns. The original
    // response remains unchanged for export, including nonprinting characters.
    const visible = segment.length > PAGE ? '\ufffd' : segment, size = stringWidth(visible);
    if (!size) continue;
    add(size > columns ? '\ufffd' : visible, Math.min(size, columns));
  }
  lines.push(row.join('')); return lines;
}
/** Only the selected response is retained. Sealed pages never reflow on append. */
export class ResponseDocument {
  private pages: string[] = [];
  private tail = '';
  private lines: string[] = [];
  private columns = 0;
  private renderedPages = 0;
  private tailLines: string[] = [];
  private tailRevision = -1;
  private carry = '';
  private revision = 0;
  constructor(text: string, private wrap = wrapPlain) { this.append(text); }
  append(text: string): void {
    if (!text) return;
    this.tail += text; this.revision++;
    while (this.tail.length > PAGE) {
      // Prefer an actual line boundary; otherwise bound even a newline-free word.
      let end = this.tail.lastIndexOf('\n', PAGE - 1) + 1;
      if (end < PAGE / 2) end = PAGE;
      // Keep surrogate pairs intact at synthetic page boundaries.
      if (end === PAGE && /[\uD800-\uDBFF]/.test(this.tail[end - 1]!)) end--;
      this.pages.push(this.tail.slice(0, end)); this.tail = this.tail.slice(end);
    }
  }
  text(): string { return this.pages.join('') + this.tail; }
  window(columns: number, count: number, scroll = 0): OutputWindow {
    columns = Math.max(1, Math.min(4096, Math.floor(columns) || 1));
    if (columns !== this.columns) { this.columns = columns; this.lines = []; this.renderedPages = 0; this.tailRevision = -1; this.carry = ''; }
    while (this.renderedPages < this.pages.length) {
      const page = this.pages[this.renderedPages++]!;
      const lines = this.wrap(this.carry + page, columns);
      this.carry = lines.pop()!;
      this.lines.push(...lines);
    }
    if (this.tailRevision !== this.revision) { this.tailLines = this.wrap(this.carry + this.tail, columns); this.tailRevision = this.revision; }
    const length = this.lines.length + this.tailLines.length, capacity = Math.max(1, count);
    const maximum = Math.max(0, length - capacity), offset = Math.max(0, Math.min(scroll, maximum));
    const start = Math.max(0, length - capacity - offset), end = Math.min(length, start + capacity);
    const lines = this.lines.slice(start, Math.min(end, this.lines.length));
    if (end > this.lines.length) lines.push(...this.tailLines.slice(Math.max(0, start - this.lines.length), end - this.lines.length));
    return { text: lines.join('\n'), maximum, range: `${start + 1}–${end} of ${length}` };
  }
}
let selected: { task: Task; raw: string; history: Task['history']; stage: Task['stage']; document: ResponseDocument } | undefined;
export function taskResponse(task: Task): ResponseDocument {
  if (!selected || selected.task !== task || selected.raw !== task.text || selected.history !== task.history || selected.stage !== task.stage) {
    const prefix = (task.history?.map(item => `Stage ${item.stage} · ${item.state}\n${item.text}`).join('\n\n') ?? '') + (task.stage ? `\n\nStage ${task.stage}\n` : '');
    selected = { task, raw: task.text, history: task.history, stage: task.stage, document: new ResponseDocument(terminalText(prefix + task.text)) };
  }
  return selected.document;
}
/** The engine supplies already-sanitized chunks. Replacement/restart invalidates the view. */
export function appendTaskText(task: Task, text: string): void {
  const cached = selected?.task === task && selected.raw === task.text && selected.history === task.history && selected.stage === task.stage ? selected : undefined;
  task.text += text;
  if (cached) { cached.raw = task.text; cached.document.append(text); }
}
