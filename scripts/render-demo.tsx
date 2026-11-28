import React from 'react';
import { renderToString } from 'ink';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Dashboard } from '../src/ui.js';
import { demoView } from '../src/demo.js';
import { HAT_PIXELS, CHEF_PIXELS, CHEF_HEAD_PIXELS, pixelSvg } from '../src/brand.js';
import { terminalImage } from './terminal-image.js';
const root = resolve(process.argv[2] ?? '.local/fixture-frames');
await mkdir(root, { recursive: true });
for (const [index, served] of [false, true].entries()) {
  const text = renderToString(<Dashboard view={demoView(served)} columns={112} />, { columns: 112 });
  await writeFile(join(root, `${index}.png`), terminalImage(text)); await writeFile(join(root, `${index}.txt`), text);
}
await writeFile('docs/logo.svg', pixelSvg(HAT_PIXELS)); await writeFile('docs/chef.svg', pixelSvg(CHEF_PIXELS));
await writeFile('docs/chef-head.svg', pixelSvg(CHEF_HEAD_PIXELS));
console.log(`Rendered labeled UI fixtures to ${root}. Public showcase uses live-showcase.tsx.`);
