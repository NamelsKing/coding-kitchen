import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

export const MAX_FRAME_BYTES = 256 * 1024;
export const PEER_CHUNK_BYTES = 16_384;
export const MAX_SEND_QUEUE_BYTES = 2 * 1024 * 1024;
export const MAX_SEND_QUEUE_MESSAGES = 256;

export function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length > MAX_FRAME_BYTES) throw new Error('Peer message exceeds frame limit');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

export class FrameDecoder {
  private header = Buffer.alloc(4);
  private headerBytes = 0;
  private payload: Buffer | null = null;
  private payloadBytes = 0;
  push(chunk: Buffer): unknown[] {
    if (chunk.length > 2 * MAX_FRAME_BYTES) throw new Error('Peer chunk exceeds receive limit');
    const messages: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.payload) {
        const copied = chunk.copy(this.header, this.headerBytes, offset);
        offset += copied;
        this.headerBytes += copied;
        if (this.headerBytes < this.header.length) break;
        const length = this.header.readUInt32BE(0);
        if (length === 0 || length > MAX_FRAME_BYTES) throw new Error('Invalid peer frame length');
        this.payload = Buffer.allocUnsafe(length);
        this.payloadBytes = 0;
        this.headerBytes = 0;
      }
      const copied = chunk.copy(this.payload, this.payloadBytes, offset);
      offset += copied;
      this.payloadBytes += copied;
      if (this.payloadBytes < this.payload.length) break;
      const value: unknown = JSON.parse(this.payload.toString('utf8'));
      this.payload = null;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Peer message must be an object');
      messages.push(value);
    }
    return messages;
  }
}

export class FrameChannel extends EventEmitter {
  private decoder = new FrameDecoder();
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;
  private paused = false;
  private queuedBytes = 0;
  private queuedMessages = 0;
  constructor(readonly socket: Duplex) {
    super();
    socket.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      try { for (const message of this.decoder.push(chunk)) { if (this.closed) break; this.emit('message', message); } }
      catch (error) { this.emit('protocol-error', error); this.close(); }
    });
    socket.on('close', () => { this.closed = true; this.emit('close'); });
    socket.on('error', error => this.emit('protocol-error', error));
  }
  send(value: unknown): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Cook disconnected'));
    const bytes = encodeFrame(value);
    if (this.queuedMessages >= MAX_SEND_QUEUE_MESSAGES || this.queuedBytes + bytes.length > MAX_SEND_QUEUE_BYTES) {
      this.close(); return Promise.reject(new Error('Peer send queue limit exceeded'));
    }
    this.queuedBytes += bytes.length; this.queuedMessages++;
    const pending = this.writeChain.then(() => new Promise<void>((resolve, reject) => {
      if (this.closed || this.socket.destroyed) return reject(new Error('Cook disconnected'));
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        this.socket.removeListener('drain', drain);
        this.socket.removeListener('close', closed);
        this.socket.removeListener('error', failed);
        error ? reject(error) : resolve();
      };
      const drain = (): void => finish();
      const closed = (): void => finish(new Error('Cook disconnected'));
      const failed = (error: Error): void => finish(error);
      const timer = setTimeout(() => { finish(new Error('Cook stopped reading')); this.close(); }, 5000);
      timer.unref();
      this.socket.once('drain', drain); this.socket.once('close', closed); this.socket.once('error', failed);
      // Hyperswarm uses streamx, whose write method has no Node-style callback.
      try { if (this.socket.write(bytes)) finish(); } catch (error) { finish(error as Error); }
    })).finally(() => { this.queuedBytes -= bytes.length; this.queuedMessages--; });
    this.writeChain = pending.catch(() => {});
    return pending;
  }
  pause(): void { if (!this.closed && !this.paused) { this.paused = true; this.socket.pause(); } }
  resume(): void { if (!this.closed && this.paused) { this.paused = false; this.socket.resume(); } }
  close(): void { this.closed = true; this.socket.destroy(); }
}
