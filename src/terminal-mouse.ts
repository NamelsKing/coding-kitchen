import type { DOMElement } from 'ink';
export interface MousePress { button: number; x: number; y: number; release: boolean }
/** SGR mouse reports only; pasted strings never use this path. */
export function mousePress(input: string): MousePress | undefined {
  const match = /^(?:\x1b)?\[<(\d{1,3});(\d{1,5});(\d{1,5})([Mm])$/.exec(input);
  if (!match) return undefined;
  return { button: Number(match[1]), x: Number(match[2]) - 1, y: Number(match[3]) - 1, release: match[4] === 'm' };
}
export function containsPoint(element: DOMElement | null | undefined, x: number, y: number): boolean {
  if (!element?.yogaNode) return false;
  const width = element.yogaNode.getComputedWidth(), height = element.yogaNode.getComputedHeight();
  let left = 0, top = 0, node: DOMElement | undefined = element;
  while (node) { left += node.yogaNode?.getComputedLeft() ?? 0; top += node.yogaNode?.getComputedTop() ?? 0; node = node.parentNode; }
  return x >= left && x < left + width && y >= top && y < top + height;
}
export function mouseTracking(stdout: NodeJS.WriteStream, enabled: boolean): void {
  if (stdout.isTTY && process.env.TERM !== 'dumb') stdout.write(enabled ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
}
