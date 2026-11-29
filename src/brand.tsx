import React from 'react';
import { Box, Text } from 'ink';

export const colors: Record<string, string> = {
  '.': '#15191f', W: '#fff4de', S: '#c3bba9', H: '#e3d6bf', K: '#302a2a',
  P: '#db956e', L: '#f6bf96', B: '#ac6551', R: '#eb735d', D: '#a84439', G: '#ddb367',
};
const hat = [
  '.....WWWWWWW.....', '...WWWWWWWWWWW...', '..WWWWWWWWWWWWW..',
  '..WWWWWHWWWWWWW..', '...WWWWWWWWWWW...', '...WWWWWWWWWWW...',
  '...WWWWWWWWWWW...', '...WWWWWWWWWWW...', '...WWWWWWWWWWW...',
  '...WWWWWWWWWWW...', '...SHHHHHHHHHS...', '...SSSSSSSSSSS...',
].map(row => row.split(''));
for (const [y, row] of ['KKKK', 'K...', 'K...', 'K...', 'KKKK'].entries())
  for (const [x, pixel] of [...row].entries()) if (pixel === 'K') hat[y + 4]![x + 6] = pixel;
export const HAT_PIXELS = hat.map(row => row.join(''));
export const CHEF_HEAD_PIXELS = [
  '..WWW.WWW...', '.WWWWWWWWWW.', '..WWWWWWWW..', '..SSSSSSSS..',
  '..KPLLLLPK..', '.PPLKLLKLPP.', '.PPLLLLLLPP.', '..PPKRRKPP..',
  '...PPLLPP...', '....BBBB....',
];
export const CHEF_PIXELS = [
  ...HAT_PIXELS,
  '...KPLLLLLLPK....', '...KPLKLLKLPK....', '...KPLLLLLLPK....',
  '....PPLBBLPP.....', '....BPLLLLPB.....', '.....BBBBBB......',
  '...WWWRDRWWW..G..', '..WWWWWRWWWWW.G..', '..PPWWKWWKWPPGG..',
  '...PWWWWWWWP..G..', '....WWKWWKWW.....', '....SSSSSSSS.....',
  '....KKK.KKK......', '...KKKK.KKKK.....',
];

/** Two pixel rows per terminal cell, retaining a compact but detailed sprite. */
export function PixelSprite({ pixels }: { pixels: string[] }): React.JSX.Element {
  const width = Math.max(...pixels.map(row => row.length));
  return <Box flexDirection="column" width={width}>
    {Array.from({ length: Math.ceil(pixels.length / 2) }, (_, y) => <Text key={y}>
      {Array.from({ length: width }, (_, x) => <Text key={x} color={colors[pixels[y * 2 + 1]?.[x] ?? '.'] ?? colors['.']!} backgroundColor={colors[pixels[y * 2]?.[x] ?? '.'] ?? colors['.']!}>▄</Text>)}
    </Text>)}
  </Box>;
}
export function pixelSvg(pixels: string[], scale = 16): string {
  const width = Math.max(...pixels.map(row => row.length));
  const rects = pixels.flatMap((row, y) => [...row].flatMap((pixel, x) => pixel === '.' ? [] : [`<rect x="${x}" y="${y}" width="1" height="1" fill="${colors[pixel]}"/>`]));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${pixels.length * scale}" viewBox="0 0 ${width} ${pixels.length}" shape-rendering="crispEdges">${rects.join('')}</svg>`;
}
