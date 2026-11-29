import { Resvg } from '@resvg/resvg-js';
const escape = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const palette = ['#15191f', '#ee827c', '#90c68c', '#e9c47b', '#85abdd', '#bd9bce', '#89c6ce', '#d9dee7'];
function color256(value: number): string {
  if (value < 16) return palette[value % 8]!;
  if (value >= 232) return `rgb(${Array(3).fill(8 + (value - 232) * 10).join(',')})`;
  const n = value - 16, levels = [0, 95, 135, 175, 215, 255];
  return `rgb(${[levels[Math.floor(n / 36)], levels[Math.floor(n / 6) % 6], levels[n % 6]].join(',')})`;
}
/** Rasterize real Ink output, preserving foreground/background half-block sprites. */
export function terminalImage(text: string, columns = 112, minimumRows = 42): Buffer {
  const lines = text.split('\n'), glyph = 9.6, lineHeight = 22, pad = 24;
  const width = Math.ceil(columns * glyph + pad * 2), height = Math.max(minimumRows, lines.length) * lineHeight + pad * 2;
  let fg = palette[7]!, bg = palette[0]!, bold = false, dim = false;
  const elements: string[] = [];
  for (const [row, line] of lines.entries()) {
    let column = 0;
    for (const chunk of line.split(/(\x1b\[[0-9;]*m)/)) {
      const match = /^\x1b\[([0-9;]*)m$/.exec(chunk);
      if (match) {
        const codes = match[1]!.split(';').map(Number);
        for (let i = 0; i < codes.length; i++) {
          const code = codes[i]!;
          if (code === 0) { fg = palette[7]!; bg = palette[0]!; bold = false; dim = false; }
          else if (code === 1) bold = true;
          else if (code === 2) dim = true;
          else if (code === 22) { bold = false; dim = false; }
          else if (code >= 30 && code <= 37) fg = palette[code - 30]!;
          else if (code === 39) fg = palette[7]!;
          else if (code === 49) bg = palette[0]!;
          else if (code >= 90 && code <= 97) fg = code === 90 ? '#718092' : palette[code - 90]!;
          else if (code >= 40 && code <= 47) bg = palette[code - 40]!;
          else if (code >= 100 && code <= 107) bg = code === 100 ? '#718092' : palette[code - 100]!;
          else if (code === 38 || code === 48) {
            let color: string | undefined;
            if (codes[i + 1] === 2) { color = `rgb(${codes.slice(i + 2, i + 5).join(',')})`; i += 4; }
            else if (codes[i + 1] === 5) { color = color256(codes[i + 2]!); i += 2; }
            if (color) { if (code === 38) fg = color; else bg = color; }
          }
        }
      } else for (const char of chunk) {
        const x = pad + column * glyph, y = pad + row * lineHeight;
        if (['▄', '▀', '█'].includes(char)) {
          elements.push(`<rect x="${x}" y="${y}" width="${glyph + .1}" height="${lineHeight}" fill="${bg}"/>`);
          elements.push(`<rect x="${x}" y="${y + (char === '▄' ? lineHeight / 2 : 0)}" width="${glyph + .1}" height="${char === '█' ? lineHeight : lineHeight / 2}" fill="${fg}"/>`);
        } else {
          if (bg !== palette[0]) elements.push(`<rect x="${x}" y="${y}" width="${glyph + .1}" height="${lineHeight}" fill="${bg}"/>`);
          if (char !== ' ') elements.push(`<text x="${x}" y="${y + lineHeight - 4}" fill="${fg}" opacity="${dim ? .66 : 1}" font-weight="${bold ? 700 : 400}">${escape(char)}</text>`);
        }
        column++;
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" rx="16" fill="#15191f"/><g font-family="Menlo,DejaVu Sans Mono,monospace" font-size="16">${elements.join('')}</g></svg>`;
  return new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'Menlo' } }).render().asPng();
}
