import React from 'react';
import { renderToString } from 'ink';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Dashboard } from '../src/ui.js';
import { dashboardFixture } from '../test/support/dashboard.js';
import { terminalImage } from './terminal-image.js';
const root = resolve(process.argv[2] ?? '.local/fixture-frames');
await mkdir(root, { recursive: true });
for (const [index, served] of [false, true].entries()) {
  const text = renderToString(<Dashboard view={dashboardFixture(served)} columns={112} />, { columns: 112 });
  await writeFile(join(root, `${index}.png`), terminalImage(text)); await writeFile(join(root, `${index}.txt`), text);
}
console.log(`Rendered labeled UI test fixtures to ${root}.`);
