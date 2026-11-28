import { createHash, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import crypto from 'hypercore-crypto';

export type PeerKey = string;
export interface Identity { publicKey: Buffer; secretKey: Buffer; key: PeerKey }
const HEX_KEY = /^[a-f0-9]{64}$/;

export function keyBytes(key: PeerKey): Buffer {
  if (!HEX_KEY.test(key)) throw new Error('Invalid cook public key');
  return Buffer.from(key, 'hex');
}

export function identityFromSeed(seed: Buffer): Identity {
  if (seed.length !== 32) throw new Error('An identity seed must be 32 bytes');
  const pair = crypto.keyPair(seed);
  return { ...pair, key: pair.publicKey.toString('hex') };
}

export function newIdentity(): Identity {
  return identityFromSeed(crypto.randomBytes(32));
}

export async function loadIdentity(directory: string): Promise<Identity> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('Identity directory must not be a symlink');
  const file = join(directory, 'identity.seed');
  try {
    await writeFile(file, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Identity seed must be a regular file');
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error('Identity seed permissions must be 0600');
  }
  return identityFromSeed(await readFile(file));
}

export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  throw new Error('Signed values must contain only finite JSON data');
}

export function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function sign(domain: string, value: unknown, identity: Identity): string {
  return crypto.sign(Buffer.from(`${domain}\n${canonical(value)}`), identity.secretKey).toString('hex');
}

export function verify(domain: string, value: unknown, signature: string, key: PeerKey): boolean {
  try {
    if (!/^[a-f0-9]{128}$/.test(signature)) return false;
    return crypto.verify(Buffer.from(`${domain}\n${canonical(value)}`), Buffer.from(signature, 'hex'), keyBytes(key));
  } catch { return false; }
}

export function sameDigest(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
