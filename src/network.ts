import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Hyperswarm, { type NoiseSocket } from 'hyperswarm';
import { z } from 'zod';
import { FrameChannel, PEER_CHUNK_BYTES } from './framing.js';
import { keyBytes, type Identity, type PeerKey } from './identity.js';
import { CookNameSchema, kitchenTopic, Membership, ProposalSchema, VoteSchema } from './membership.js';

const Key = z.string().regex(/^[a-f0-9]{64}$/);
const TaskState = z.enum(['queued', 'offered', 'cooking', 'done', 'declined', 'cancelled', 'interrupted', 'failed']);
export const SharedStatusSchema = z.object({
  type: z.literal('task.status'), taskId: z.string().uuid(), requester: Key,
  worker: Key.optional(), attempt: z.string().uuid(), state: TaskState,
  createdAt: z.string().datetime(), title: z.string().max(120).optional(),
}).strict();
export type SharedStatus = z.infer<typeof SharedStatusSchema>;
export const PresenceSchema = z.object({
  type: z.literal('presence'), auto: z.boolean(), busy: z.boolean(), accepting: z.boolean().optional(),
  dailyMinutesRemaining: z.number().nonnegative().max(1440).nullable().optional(),
  harnesses: z.array(z.enum(['codex', 'claude', 'cursor', 'pi', 'custom'])).max(8),
  remainingPercent: z.number().min(0).max(100).optional(),
  allowanceSource: z.enum(['snapshot', 'observed', 'manual', 'unknown']).optional(),
  checkedAt: z.string().datetime(),
}).strict();
export type Presence = z.infer<typeof PresenceSchema>;
export const PublicControlSchema = z.discriminatedUnion('type', [
  SharedStatusSchema, PresenceSchema,
  z.object({ type: z.literal('governance.proposal'), proposal: ProposalSchema }).strict(),
  z.object({ type: z.literal('governance.vote'), proposal: ProposalSchema, vote: VoteSchema }).strict(),
  z.object({ type: z.literal('governance.suggest'), key: Key, name: CookNameSchema }).strict(),
]);
export type PublicControl = z.infer<typeof PublicControlSchema>;
export const WIRE_VERSION = 5;
const Hello = z.object({ type: z.literal('hello'), version: z.literal(WIRE_VERSION), kitchenId: Key, proof: Key }).strict();
const MAX_RECEIVE_QUEUE_BYTES = 2 * 1024 * 1024;
const RECEIVE_HIGH_WATER = 512 * 1024;
const RECEIVE_LOW_WATER = 128 * 1024;
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const HistoryStart = z.object({ type: z.literal('membership.start'), size: z.number().int().min(2).max(MAX_HISTORY_BYTES), hash: Key }).strict();
const HistoryChunk = z.object({ type: z.literal('membership.chunk'), index: z.number().int().nonnegative(), data: z.string().max(24_000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict();
const HistoryEnd = z.object({ type: z.literal('membership.end') }).strict();
export const JoinRequestSchema = z.object({ type: z.literal('join.request'), name: CookNameSchema }).strict();
const PRIVATE_TYPES = new Set(['task.route', 'recipe.close', 'task.offer', 'task.claim', 'task.accept', 'task.decline', 'task.policy.denied', 'task.payload', 'task.stream', 'task.result', 'task.cancel', 'task.checkpoint.request', 'task.checkpoint', 'task.ping', 'task.pong', 'task.delivery.offer', 'task.delivery.ready', 'task.delivery.ack', 'task.delivery.reject', 'transfer.start', 'transfer.chunk', 'transfer.end']);
interface PeerConnection {
  key: PeerKey; channel: FrameChannel; hello: boolean; authorized: boolean; receivedJoin: boolean; sentJoin: boolean;
  incomingHistory?: { size: number; hash: string; chunks: Buffer[]; received: number; index: number };
  sendingHistory?: Promise<void>; historyDirty: boolean; closed: boolean; processing: Promise<void>; connectedEmitted: boolean;
}
export interface NetworkOptions { dht?: unknown; bootstrap?: { host: string; port: number }[]; maxPeers?: number }

export class KitchenNetwork extends EventEmitter {
  private swarm: Hyperswarm;
  private connections = new Map<PeerKey, PeerConnection>();
  private directPeers = new Set<PeerKey>();
  private stopped = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  constructor(readonly identity: Identity, readonly membership: Membership, options: NetworkOptions = {}, private persistMembership: () => Promise<void> = async () => {}) {
    super();
    this.swarm = new Hyperswarm({ keyPair: identity, maxPeers: options.maxPeers ?? 32,
      ...(options.dht ? { dht: options.dht } : {}), ...(options.bootstrap ? { bootstrap: options.bootstrap } : {}) });
    this.swarm.on('connection', (socket: NoiseSocket) => this.attach(socket));
    this.swarm.on('error', (error: Error) => this.emit('warning', error));
  }
  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Kitchen network is closed'));
    return this.starting ??= this.startNetwork();
  }
  private async startNetwork(): Promise<void> {
    void this.swarm.listen().catch(error => { if (!this.stopped) this.emit('warning', error); });
    if (this.identity.key !== this.membership.invite.genesis.body.creator.key) this.swarm.joinPeer(keyBytes(this.membership.invite.genesis.body.creator.key));
    this.connectRoster();
    const discovery = this.swarm.join(kitchenTopic(this.membership.invite), { server: true, client: true });
    void discovery.flushed().catch(error => { if (!this.stopped) this.emit('warning', error); });
  }
  private async dispatch(type: 'private' | 'control', event: unknown): Promise<void> {
    for (const listener of this.rawListeners(type)) {
      if (this.stopped) break;
      await listener.call(this, event);
    }
  }
  private proof(socket: NoiseSocket, sender: Buffer): string {
    return createHmac('sha256', Buffer.from(this.membership.invite.discoverySecret, 'hex'))
      .update(`coding-kitchen/hello/v${WIRE_VERSION}\n`).update(socket.handshakeHash).update(sender).digest('hex');
  }
  private attach(socket: NoiseSocket): void {
    if (this.stopped || !Buffer.isBuffer(socket.remotePublicKey) || !Buffer.isBuffer(socket.handshakeHash)) { socket.destroy(); return; }
    const key = socket.remotePublicKey.toString('hex');
    if (this.connections.has(key) || (!this.membership.has(key) && [...this.connections.values()].filter(peer => !this.membership.has(peer.key)).length >= 4)) { socket.destroy(); return; }
    const channel = new FrameChannel(socket);
    const peer: PeerConnection = { key, channel, hello: false, authorized: false, receivedJoin: false, sentJoin: false, historyDirty: false, closed: false, processing: Promise.resolve(), connectedEmitted: false };
    this.connections.set(key, peer);
    const timer = setTimeout(() => { if (!peer.hello) channel.close(); }, 10_000);
    timer.unref();
    const admissionTimer = setTimeout(() => { if (!this.membership.has(key)) channel.close(); }, 120_000);
    admissionTimer.unref();
    let pendingMessages = 0, pendingBytes = 0;
    channel.on('message', (message: unknown) => {
      if (this.stopped || peer.closed) return;
      const size = Buffer.byteLength(JSON.stringify(message));
      if (pendingMessages >= 1024 || pendingBytes + size > MAX_RECEIVE_QUEUE_BYTES) {
        peer.closed = true; this.emit('audit', { peer: key }); channel.close(); return;
      }
      pendingMessages++; pendingBytes += size;
      if (pendingBytes >= RECEIVE_HIGH_WATER) channel.pause();
      peer.processing = peer.processing.then(() => this.receive(peer, socket, message)).catch(error => {
        if (!this.stopped && !peer.closed) {
          this.emit('audit', { peer: key }); this.emit('warning', new Error(`Cook ${key.slice(0, 8)}: ${(error as Error).message}`));
        }
        peer.closed = true; channel.close();
      }).finally(() => {
        pendingMessages--; pendingBytes -= size;
        if (!this.stopped && !peer.closed && pendingBytes <= RECEIVE_LOW_WATER) channel.resume();
      });
    });
    channel.on('protocol-error', () => { peer.closed = true; this.emit('audit', { peer: key }); channel.close(); });
    channel.on('close', () => {
      peer.closed = true;
      clearTimeout(timer);
      clearTimeout(admissionTimer);
      if (this.connections.get(key) === peer) this.connections.delete(key);
      if (peer.hello && !this.stopped) this.emit('disconnected', key);
    });
    void channel.send({ type: 'hello', version: WIRE_VERSION, kitchenId: this.membership.state.kitchenId, proof: this.proof(socket, this.identity.publicKey) }).catch(() => channel.close());
  }
  private async receive(peer: PeerConnection, socket: NoiseSocket, raw: unknown): Promise<void> {
    if (this.stopped || peer.closed || this.connections.get(peer.key) !== peer) return;
    const message = raw as Record<string, unknown>;
    if (!peer.hello) {
      const hello = Hello.parse(raw);
      const expected = this.proof(socket, socket.remotePublicKey);
      if (hello.kitchenId !== this.membership.state.kitchenId || !timingSafeEqual(Buffer.from(hello.proof, 'hex'), Buffer.from(expected, 'hex'))) throw new Error('Kitchen handshake rejected');
      peer.hello = true;
      void this.synchronizePeer(peer).catch(() => peer.channel.close());
      return;
    }
    if (message.type === 'membership.start') {
      if (peer.incomingHistory) throw new Error('Membership history transfer is already active');
      const start = HistoryStart.parse(raw);
      peer.incomingHistory = { size: start.size, hash: start.hash, chunks: [], received: 0, index: 0 };
      return;
    }
    if (message.type === 'membership.chunk') {
      const chunk = HistoryChunk.parse(raw), transfer = peer.incomingHistory;
      if (!transfer || chunk.index !== transfer.index++) throw new Error('Unexpected membership history chunk');
      const bytes = Buffer.from(chunk.data, 'base64');
      const expected = Math.min(PEER_CHUNK_BYTES, transfer.size - transfer.received);
      if (expected <= 0 || bytes.length !== expected || bytes.toString('base64') !== chunk.data) throw new Error('Invalid membership history data');
      transfer.received += bytes.length;
      transfer.chunks.push(bytes); return;
    }
    if (message.type === 'membership.end') {
      HistoryEnd.parse(raw);
      const transfer = peer.incomingHistory; delete peer.incomingHistory;
      if (!transfer || transfer.received !== transfer.size) throw new Error('Incomplete membership history');
      const bytes = Buffer.concat(transfer.chunks);
      if (createHash('sha256').update(bytes).digest('hex') !== transfer.hash) throw new Error('Membership history checksum mismatch');
      if (!this.membership.frozen && transfer.hash === this.membership.encodedHistory.hash) return;
      const history: unknown = JSON.parse(bytes.toString('utf8'));
      let changed: boolean;
      try { changed = this.membership.importHistory(history); }
      catch (error) { if (this.membership.frozen) await this.persistMembership(); throw error; }
      if (changed) { await this.persistMembership(); await this.syncMembership(); }
      return;
    }
    if (message.type === 'join.request') {
      if (peer.receivedJoin) throw new Error('Repeated admission request');
      peer.receivedJoin = true; this.emit('join-request', { key: peer.key, name: JoinRequestSchema.parse(raw).name }); return;
    }
    if (!this.membership.has(this.identity.key) || !this.membership.has(peer.key)) throw new Error('Cook is not approved in the current roster');
    if (PRIVATE_TYPES.has(String(message.type))) { await this.dispatch('private', { from: peer.key, message: raw }); return; }
    const control = PublicControlSchema.parse(raw);
    if (control.type === 'task.status' && control.requester !== peer.key) throw new Error('Only the requester publishes task status');
    if (control.type === 'governance.proposal' && control.proposal.body.proposer !== peer.key) throw new Error('Proposal sender is not its proposer');
    if (control.type === 'governance.vote' && control.vote.key !== peer.key) throw new Error('Vote sender does not match its authenticated key');
    await this.dispatch('control', { from: peer.key, message: control });
  }
  isConnected(key: PeerKey): boolean { const peer = this.connections.get(key); return !!peer?.hello && peer.authorized && !peer.closed && this.membership.has(key); }
  connectedKeys(): PeerKey[] { return [...this.connections.values()].filter(peer => peer.hello && peer.authorized && !peer.closed && this.membership.has(peer.key)).map(peer => peer.key); }
  async requestAdmission(name: string): Promise<void> {
    const message = JoinRequestSchema.parse({ type: 'join.request', name });
    await Promise.all([...this.connections.values()].filter(peer => peer.hello && !peer.sentJoin).map(peer => {
      peer.sentJoin = true; return peer.channel.send(message);
    }));
  }
  async send(key: PeerKey, message: unknown): Promise<void> {
    const peer = this.connections.get(key);
    if (this.stopped || peer?.closed || !peer?.hello || !peer.authorized || !this.membership.has(this.identity.key) || !this.membership.has(key)) throw new Error('Approved cook is not connected');
    await peer.channel.send(message);
  }
  async broadcast(message: PublicControl): Promise<void> {
    const parsed = PublicControlSchema.parse(message);
    await Promise.all(this.connectedKeys().map(key => this.send(key, parsed).catch(() => {})));
  }
  async syncMembership(): Promise<void> {
    if (this.stopped) return;
    this.connectRoster();
    for (const peer of this.connections.values()) {
      if (!peer.hello) continue;
      if (!this.membership.has(this.identity.key) || (peer.authorized && !this.membership.has(peer.key))) {
        this.swarm.leavePeer(keyBytes(peer.key)); peer.channel.close(); continue;
      }
      void this.synchronizePeer(peer).catch(() => peer.channel.close());
    }
    this.emit('membership', this.membership.state);
  }
  private connectRoster(): void {
    if (this.stopped) return;
    const approved = new Set(this.membership.has(this.identity.key) ? this.membership.state.members.map(member => member.key).filter(key => key !== this.identity.key) : []);
    for (const key of this.directPeers) if (!approved.has(key)) { this.swarm.leavePeer(keyBytes(key)); this.directPeers.delete(key); }
    if (!this.membership.has(this.identity.key)) return;
    for (const key of approved) if (!this.directPeers.has(key)) { this.directPeers.add(key); this.swarm.joinPeer(keyBytes(key)); }
  }
  private async sendHistory(peer: PeerConnection): Promise<void> {
    peer.historyDirty = true;
    if (peer.sendingHistory) return peer.sendingHistory;
    const sending = (async () => {
      do {
        peer.historyDirty = false;
        const history = this.membership.encodedHistory, bytes = Buffer.from(history.json);
        if (bytes.length > MAX_HISTORY_BYTES) throw new Error('Kitchen membership history exceeds supported limit');
        await peer.channel.send({ type: 'membership.start', size: bytes.length, hash: history.hash });
        let index = 0;
        for (let offset = 0; offset < bytes.length; offset += PEER_CHUNK_BYTES) {
          await peer.channel.send({ type: 'membership.chunk', index: index++, data: bytes.subarray(offset, offset + PEER_CHUNK_BYTES).toString('base64') });
        }
        await peer.channel.send({ type: 'membership.end' });
      } while (peer.historyDirty && !this.stopped && !peer.closed);
    })();
    peer.sendingHistory = sending;
    try { await sending; } finally { delete peer.sendingHistory; }
  }
  private async synchronizePeer(peer: PeerConnection): Promise<void> {
    await this.sendHistory(peer);
    if (this.stopped || peer.closed || this.connections.get(peer.key) !== peer) return;
    const approved = this.membership.has(peer.key), changed = !peer.authorized && approved;
    peer.authorized = approved;
    if (!peer.connectedEmitted || changed) {
      peer.connectedEmitted = true; this.emit('connected', { key: peer.key, approved });
    }
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    return this.stopping = this.stopNetwork();
  }
  private async stopNetwork(): Promise<void> {
    const peers = [...this.connections.values()];
    for (const peer of peers) { peer.closed = true; peer.channel.close(); }
    await Promise.allSettled(peers.flatMap(peer => [peer.processing, ...(peer.sendingHistory ? [peer.sendingHistory] : [])]));
    this.connections.clear();
    try { await this.swarm.clear(); }
    finally { await this.swarm.destroy({ force: true }); }
    await this.starting?.catch(() => {});
  }
}
