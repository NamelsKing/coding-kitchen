declare module 'hypercore-crypto' {
  export interface KeyPair { publicKey: Buffer; secretKey: Buffer }
  const crypto: {
    keyPair(seed?: Buffer): KeyPair;
    validateKeyPair(pair: KeyPair): boolean;
    sign(message: Buffer, secretKey: Buffer): Buffer;
    verify(message: Buffer, signature: Buffer, publicKey: Buffer): boolean;
    randomBytes(size: number): Buffer;
    hash(data: Buffer): Buffer;
  };
  export default crypto;
}
declare module 'hyperswarm' {
  import { EventEmitter } from 'node:events';
  import { Duplex } from 'node:stream';
  export interface NoiseSocket extends Duplex { remotePublicKey: Buffer; handshakeHash: Buffer }
  export default class Hyperswarm extends EventEmitter {
    constructor(options?: { keyPair?: { publicKey: Buffer; secretKey: Buffer }; dht?: unknown; bootstrap?: { host: string; port: number }[]; maxPeers?: number });
    join(topic: Buffer, options?: { server?: boolean; client?: boolean }): { flushed(): Promise<void> };
    joinPeer(key: Buffer): void;
    leavePeer(key: Buffer): void;
    listen(): Promise<void>;
    clear(): Promise<unknown>;
    destroy(options?: { force?: boolean }): Promise<void>;
    connections: Set<NoiseSocket>;
  }
}
declare module '@hyperswarm/testnet' {
  export default function createTestnet(size?: number, options?: { host?: string }): Promise<{
    bootstrap: { host: string; port: number }[]; createNode(options?: { firewalled?: boolean }): unknown; destroy(): Promise<void>;
  }>;
}
