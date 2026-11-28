#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.KITCHEN_ARG_LOG, JSON.stringify({ binary: process.argv[1].split('/').pop(), args }) + '\n');
if (args.includes('rev-parse')) process.stdout.write('a'.repeat(40) + '\n');
else if (args.includes('diff')) process.stdout.write('safe.txt\0');
else if (process.argv[1].endsWith('gh')) process.stdout.write('https://github.com/example/demo/pull/1\n');
