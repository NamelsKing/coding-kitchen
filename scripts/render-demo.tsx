import React from 'react';
import { renderToString } from 'ink';
import { Resvg } from '@resvg/resvg-js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Dashboard } from '../src/ui.js';
import { demoView } from '../src/demo.js';

const root = resolve(process.argv[2] ?? '.local/demo-frames');
await mkdir(root, { recursive: true });
const escape = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const palette = ['#15191f', '#ee827c', '#90c68c', '#e9c47b', '#85abdd', '#bd9bce', '#89c6ce', '#d9dee7'];
for (const [index, served] of [false, true].entries()) {
  const text = renderToString(<Dashboard view={demoView(served)} columns={108} />, { columns: 108 });
  const lines = text.split('\n');
  const glyph = 9.6, lineHeight = 22, pad = 28, width = Math.ceil(108 * glyph + pad * 2), height = lines.length * lineHeight + pad * 2;
  let color = palette[7]!, bold = false, dim = false;
  const elements: string[] = [];
  for (const [row, line] of lines.entries()) {
    let column = 0;
    const chunks = line.split(/(\x1b\[[0-9;]*m)/);
    for (const chunk of chunks) {
      const match = /^\x1b\[([0-9;]*)m$/.exec(chunk);
      if (match) {
        const codes = match[1]!.split(';').map(Number);
        for (let i = 0; i < codes.length; i++) {
          const code = codes[i]!;
          if (code === 0) { color = palette[7]!; bold = false; dim = false; }
          else if (code === 1) bold = true;
          else if (code === 2) dim = true;
          else if (code === 22) { bold = false; dim = false; }
          else if (code >= 30 && code <= 37) color = palette[code - 30]!;
          else if (code === 39) color = palette[7]!;
          else if (code === 90) color = '#718092';
          else if (code === 38 && codes[i + 1] === 2) { color = `rgb(${codes.slice(i + 2, i + 5).join(',')})`; i += 4; }
        }
      } else if (chunk) {
        // One text element per cell keeps actual terminal columns aligned across fallback glyph fonts.
        for (const char of chunk) {
          if (char !== ' ') elements.push(`<text x="${pad + column * glyph}" y="${pad + (row + 1) * lineHeight - 4}" fill="${color}" opacity="${dim ? .66 : 1}" font-weight="${bold ? 700 : 400}">${escape(char)}</text>`);
          column++;
        }
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" rx="16" fill="#15191f"/><g font-family="DejaVu Sans Mono,Menlo,monospace" font-size="16">${elements.join('')}</g></svg>`;
  const raster = new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'Menlo' } });
  await writeFile(join(root, `${index}.png`), raster.render().asPng());
  await writeFile(join(root, `${index}.txt`), text);
}
console.log(`Rendered two actual dashboard states to ${root}`);
