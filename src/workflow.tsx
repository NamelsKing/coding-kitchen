import React, { useRef, useState } from 'react';
import { Box, Text, useInput, usePaste, useStdout, type DOMElement } from 'ink';
import { editComposer, initialNavigation } from './navigation.js';
import { terminalText } from './harness.js';
import { containsPoint, mousePress, mouseTracking } from './terminal-mouse.js';
import wrapAnsi from 'wrap-ansi';
import { copyText, readText } from './clipboard.js';

export interface Choice { label: string; hint?: string; run(): Promise<Flow | null> | Flow | null }
export interface Field { label: string; value?: string; secret?: boolean }
export interface Flow {
  title: string; description?: string; choices?: Choice[]; fields?: Field[];
  submit?(values: string[]): Promise<Flow | null>; back?(): Promise<Flow | null> | Flow | null;
}
export const menu = (title: string, choices: Choice[], description?: string): Flow => ({ title, choices, ...(description ? { description } : {}) });
export const form = (title: string, fields: Field[], submit: NonNullable<Flow['submit']>, description?: string): Flow => ({ title, fields, submit, ...(description ? { description } : {}) });
export function confirm(title: string, description: string, action: Choice['run']): Flow {
  return menu(title, [{ label: 'Cancel', run: () => null }, { label: 'Confirm', run: action }], description);
}

/** One input owner for menus and bounded, paste-safe forms. No shell interpolation. */
export function FlowPanel({ flow, onChange, clipboardReader = readText, active = true }: { flow: Flow; onChange(flow: Flow | null): void; clipboardReader?(): Promise<string>; active?: boolean }): React.JSX.Element {
  const { stdout } = useStdout();
  const panel = useRef<DOMElement>(null);
  const targets = useRef<(DOMElement | null)[]>([]), submitTarget = useRef<DOMElement>(null), backTarget = useRef<DOMElement>(null);
  const [selected, setSelected] = useState(0), [values, setValues] = useState(() => (flow.fields ?? []).map(field => field.value ?? ''));
  const [editor, setEditor] = useState(() => ({ ...initialNavigation(), composing: true, input: values[0] ?? '', cursor: Array.from(values[0] ?? '').length }));
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const current = useRef({ selected, values, editor }); current.current = { selected, values, editor };
  React.useEffect(() => { mouseTracking(stdout, !busy && active); return () => mouseTracking(stdout, false); }, [stdout, busy, active]);
  const working = useRef(false), revision = useRef(0), mounted = useRef(true);
  React.useEffect(() => () => { mounted.current = false; revision.current++; }, []);
  const run = (action: Choice['run']): void => {
    if (working.current) return; working.current = true; mouseTracking(stdout, false); setBusy(true); setNotice('Working…'); revision.current++;
    void Promise.resolve().then(action).then(next => { if (mounted.current) onChange(next); })
      .catch(error => { if (mounted.current) setNotice(terminalText((error as Error).message)); })
      .finally(() => { working.current = false; if (mounted.current) setBusy(false); });
  };
  const paste = (text: string): void => {
    revision.current++;
    if (!active || working.current || !flow.fields) return;
    const state = current.current, next = editComposer(state.editor, text, { name: 'paste' });
    const updated = [...state.values]; updated[state.selected] = next.navigation.input;
    current.current = { ...state, values: updated, editor: next.navigation }; setEditor(next.navigation); setValues(updated);
    if (next.notice) setNotice(next.notice);
  };
  usePaste(paste);
  useInput((input, key) => {
    if (!active || working.current) return;
    const version = ++revision.current, state = current.current;
    const mouse = mousePress(input);
    if (mouse) {
      let root = panel.current; while (root?.parentNode) root = root.parentNode;
      if ((root?.yogaNode?.getComputedHeight() ?? 0) > (stdout.rows || 44)) return;
      if (mouse.release) return;
      if (mouse.button === 0) {
        if (containsPoint(backTarget.current, mouse.x, mouse.y)) { run(() => flow.back?.() ?? null); return; }
        if (flow.submit && containsPoint(submitTarget.current, mouse.x, mouse.y)) { run(() => flow.submit!(state.values)); return; }
        const index = targets.current.findIndex(target => containsPoint(target, mouse.x, mouse.y));
        if (index < 0) return;
        if (flow.choices) { run(flow.choices[index]!.run); return; }
        const text = state.values[index] ?? '', next = { ...initialNavigation(), composing: true, input: text, cursor: Array.from(text).length };
        current.current = { ...state, selected: index, editor: next }; setSelected(index); setEditor(next);
      }
      return;
    }
    if (key.escape) { run(() => flow.back?.() ?? null); return; }
    if (key.ctrl && input === 'v' && flow.fields) { void clipboardReader().then(text => { if (mounted.current && revision.current === version) paste(text); }).catch(error => setNotice(terminalText(error.message))); return; }
    if (key.ctrl && input === 'c') {
      if (flow.fields && !flow.fields[state.selected]?.secret) void copyText(state.values[state.selected] ?? '').then(() => setNotice('Field copied.')).catch(error => setNotice(terminalText(error.message)));
      else setNotice('Esc goes back. Use the Copy invite action to share an invite.');
      return;
    }
    if (key.pageUp || key.pageDown) { setDescriptionPage(page => Math.max(0, Math.min(Math.ceil(descriptionLines.length / 4) - 1, page + (key.pageDown ? 1 : -1)))); return; }
    const count = flow.fields?.length ?? flow.choices?.length ?? 0;
    if (!count) return;
    if (key.upArrow || key.downArrow || key.tab || key.return && flow.fields && state.selected < count - 1) {
      const index = (state.selected + (key.upArrow || key.tab && key.shift ? count - 1 : 1)) % count;
      const text = state.values[index] ?? '', next = { ...initialNavigation(), composing: true, input: text, cursor: Array.from(text).length };
      current.current = { ...state, selected: index, editor: next }; setSelected(index); setEditor(next); return;
    }
    if (key.return) { run(() => flow.fields ? flow.submit!(state.values) : flow.choices![state.selected]!.run()); return; }
    if (flow.fields) {
      const name = key.leftArrow ? 'left' : key.rightArrow ? 'right' : key.backspace ? 'backspace' : key.delete ? 'delete' : key.home ? 'home' : key.end ? 'end' : input;
      const next = editComposer(state.editor, input, { name, ctrl: key.ctrl });
      const updated = [...state.values]; updated[state.selected] = next.navigation.input;
      current.current = { ...state, values: updated, editor: next.navigation }; setEditor(next.navigation); setValues(updated);
      if (next.notice) setNotice(next.notice);
    }
  }, { isActive: active });
  const preview = (index: number): React.ReactNode => {
    const chars = Array.from(values[index] ?? ''), caret = index === selected ? editor.cursor : 0, start = Math.max(0, caret - 70), clean = (text: string) => terminalText(text).replaceAll('\n', '↵');
    return <>{start ? '…' : ''}{clean(chars.slice(start, index === selected ? caret : start + 86).join(''))}{index === selected && <><Text inverse>{clean(chars[caret] ?? ' ')}</Text>{clean(chars.slice(caret + 1, start + 86).join(''))}</>}{start + 86 < chars.length ? '…' : ''}</>;
  };
  const items = flow.fields ?? flow.choices ?? [], pageSize = (stdout.rows || 44) < 44 ? 3 : 5, start = Math.max(0, Math.min(selected - Math.floor(pageSize / 2), items.length - pageSize));
  const descriptionLines = flow.description ? wrapAnsi(terminalText(flow.description), Math.max(40, (stdout.columns || 112) - 12), { hard: true }).split('\n') : [];
  const [descriptionPage, setDescriptionPage] = useState(0);
  return <Box ref={panel} flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1}>
    <Text color="yellow" bold>{flow.title}</Text>
    {descriptionLines.length > 0 && <Text>{descriptionLines.slice(descriptionPage * 4, descriptionPage * 4 + 4).join('\n')}</Text>}
    {descriptionLines.length > 4 && <Text dimColor>PgUp/PgDn details · page {descriptionPage + 1}/{Math.ceil(descriptionLines.length / 4)}</Text>}
    <Text dimColor>{flow.fields ? 'Tab / ↑↓ fields · Enter next / save · Ctrl+V paste · Ctrl+C copy field · Esc back' : 'Click or ↑↓ choose · Enter select · Esc back'}</Text>
    {items.slice(start, start + pageSize).map((item, offset) => { const index = start + offset, active = index === selected;
      return <Box ref={node => { targets.current[index] = node; }} key={index} marginTop={1} flexDirection="column"><Text color={active ? 'cyan' : 'white'} bold={active}>{active ? '› ' : '  '}{terminalText(item.label)}</Text>
        {flow.fields ? <Text color={active ? 'yellow' : 'gray'}>  {flow.fields[index]?.secret ? values[index] ? '[private invite entered]' : 'Paste private invite' : preview(index)}</Text> : (item as Choice).hint && <Text dimColor>  {terminalText((item as Choice).hint!)}</Text>}
      </Box>;
    })}
    {items.length > pageSize && <Text dimColor>{selected + 1} of {items.length} · scroll with ↑↓</Text>}
    <Box marginTop={1} gap={3}>{flow.fields && <Box ref={submitTarget}><Text color="green" bold>[ Save / Continue ]</Text></Box>}<Box ref={backTarget}><Text dimColor>[ Back ]</Text></Box></Box>
    <Box marginTop={1}><Text color={busy ? 'yellow' : 'red'}>{notice || ' '}</Text></Box>
  </Box>;
}
