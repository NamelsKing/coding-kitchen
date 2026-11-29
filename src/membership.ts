import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { digest, sign, verify, type Identity, type PeerKey } from './identity.js';

const Key = z.string().regex(/^[a-f0-9]{64}$/);
const Signature = z.string().regex(/^[a-f0-9]{128}$/);
export const CookNameSchema = z.string().trim().min(1).max(48).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/);
const Name = CookNameSchema;
export const MemberSchema = z.object({ key: Key, name: Name }).strict();
export type Member = z.infer<typeof MemberSchema>;
const GenesisBodySchema = z.object({ version: z.literal(1), kitchenId: Key, name: Name, creator: MemberSchema }).strict();
const GenesisSchema = z.object({ body: GenesisBodySchema, signature: Signature }).strict();
export const InviteSchema = z.object({ version: z.literal(1), discoverySecret: Key, genesis: GenesisSchema }).strict();
export type Invite = z.infer<typeof InviteSchema>;
export const ActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('admit'), member: MemberSchema }).strict(),
  z.object({ type: z.literal('remove'), key: Key }).strict(),
  z.object({ type: z.literal('lock') }).strict(),
]);
export type MembershipAction = z.infer<typeof ActionSchema>;
const ProposalBodySchema = z.object({ kitchenId: Key, epoch: z.number().int().positive(), previous: Key, action: ActionSchema, proposer: Key }).strict();
export const ProposalSchema = z.object({ body: ProposalBodySchema, signature: Signature }).strict();
export type Proposal = z.infer<typeof ProposalSchema>;
export const VoteSchema = z.object({ key: Key, approve: z.boolean(), signature: Signature }).strict();
export type Vote = z.infer<typeof VoteSchema>;
export const CertificateSchema = z.object({ proposal: ProposalSchema, votes: z.array(VoteSchema).min(1).max(128) }).strict();
export type Certificate = z.infer<typeof CertificateSchema>;
const MAX_HISTORY_ENTRIES = 1024;
export const HistorySchema = z.array(CertificateSchema).max(MAX_HISTORY_ENTRIES);
export const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
export interface Roster {
  kitchenId: string; name: string; creator: PeerKey; epoch: number; locked: boolean;
  members: Member[]; lastDecision: string;
}
const GENESIS_DOMAIN = 'coding-kitchen/genesis/v1';
const PROPOSAL_DOMAIN = 'coding-kitchen/proposal/v1';
const VOTE_DOMAIN = 'coding-kitchen/vote/v1';

export function createInvite(identity: Identity, kitchenName: string, cookName: string): Invite {
  const discoverySecret = randomBytes(32).toString('hex');
  const body = GenesisBodySchema.parse({ version: 1, name: kitchenName,
    kitchenId: digest({ creator: identity.key, discoverySecret }), creator: { key: identity.key, name: cookName } });
  return { version: 1, discoverySecret, genesis: { body, signature: sign(GENESIS_DOMAIN, body, identity) } };
}
export function encodeInvite(invite: Invite): string { return `CK1.${Buffer.from(JSON.stringify(invite)).toString('base64url')}`; }
export function decodeInvite(code: string): Invite {
  if (!code.startsWith('CK1.') || code.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(code.slice(4))) throw new Error('Invalid kitchen invite');
  const invite = InviteSchema.parse(JSON.parse(Buffer.from(code.slice(4), 'base64url').toString('utf8')));
  const body = invite.genesis.body;
  if (body.kitchenId !== digest({ creator: body.creator.key, discoverySecret: invite.discoverySecret }) ||
      !verify(GENESIS_DOMAIN, body, invite.genesis.signature, body.creator.key)) throw new Error('Kitchen invite signature is invalid');
  return invite;
}
export function kitchenTopic(invite: Invite): Buffer {
  return Buffer.from(digest({ domain: 'coding-kitchen/discovery/v1', secret: invite.discoverySecret }), 'hex');
}

function initialRoster(invite: Invite): Roster {
  decodeInvite(encodeInvite(invite));
  const body = invite.genesis.body;
  return { kitchenId: body.kitchenId, name: body.name, creator: body.creator.key, epoch: 0, locked: false,
    members: [body.creator], lastDecision: digest(body) };
}
export function coordinator(roster: Roster): PeerKey {
  return roster.members.find(member => member.key === roster.creator)?.key ?? [...roster.members].sort((a, b) => a.key.localeCompare(b.key))[0]!.key;
}
function validateAction(roster: Roster, action: MembershipAction): void {
  if (action.type === 'lock' && roster.locked) throw new Error('Kitchen is already locked');
  if (action.type === 'admit' && (roster.members.length >= 128 || roster.members.some(member => member.key === action.member.key))) throw new Error('Cook already admitted or kitchen is full');
  if (action.type === 'remove' && (!roster.members.some(member => member.key === action.key) || roster.members.length === 1)) throw new Error('Cannot remove this cook');
  if (action.type === 'remove' && !roster.locked && action.key === roster.creator) throw new Error('Lock the kitchen before removing its creator');
}
function validateProposal(roster: Roster, candidate: unknown): Proposal {
  const proposal = ProposalSchema.parse(candidate);
  const body = proposal.body;
  if (body.kitchenId !== roster.kitchenId || body.epoch !== roster.epoch + 1 || body.previous !== digest(roster)) throw new Error('Stale or foreign membership proposal');
  if ((!roster.locked && body.proposer !== roster.creator) || !roster.members.some(member => member.key === body.proposer) || !verify(PROPOSAL_DOMAIN, body, proposal.signature, body.proposer)) throw new Error('Invalid membership proposer signature');
  validateAction(roster, body.action);
  return proposal;
}
function nextRoster(roster: Roster, certificate: Certificate): Roster {
  const proposal = validateProposal(roster, certificate.proposal);
  const seen = new Set<string>();
  let yes = 0, no = 0;
  const proposalHash = digest(proposal);
  for (const vote of certificate.votes) {
    if (seen.has(vote.key) || !roster.members.some(member => member.key === vote.key)) throw new Error('Duplicate or unapproved membership voter');
    if (!verify(VOTE_DOMAIN, { proposalHash, approve: vote.approve }, vote.signature, vote.key)) throw new Error('Invalid membership vote signature');
    if (!roster.locked && vote.key !== roster.creator) throw new Error('Only creator approves setup changes');
    seen.add(vote.key); if (vote.approve) yes++; else no++;
  }
  const majority = roster.locked ? Math.floor(roster.members.length / 2) + 1 : 1;
  if (yes < majority && no < majority) throw new Error('Membership decision lacks a strict majority');
  const approved = yes >= majority;
  const next: Roster = structuredClone(roster);
  next.epoch++; next.lastDecision = digest({ proposal, approved });
  if (approved) {
    const action = proposal.body.action;
    if (action.type === 'admit') next.members.push(action.member);
    else if (action.type === 'remove') next.members = next.members.filter(member => member.key !== action.key);
    else next.locked = true;
  }
  next.members.sort((a, b) => a.key.localeCompare(b.key));
  return next;
}

/** Local state is accepted only when its full history verifies against the pinned invite. */
export class Membership {
  private roster: Roster;
  private certificates: Certificate[] = [];
  private certificateText: string[] = [];
  private rosterDigests: string[] = [];
  private encoded?: Readonly<{ json: string; hash: string }>;
  private ballots: Record<string, string>;
  frozen = false;
  constructor(readonly invite: Invite, history: unknown = [], ballots: Record<string, string> = {}, frozen = false) {
    this.roster = initialRoster(invite); this.ballots = { ...ballots };
    this.importHistory(history); this.frozen = frozen;
  }
  get state(): Roster { return structuredClone(this.roster); }
  get history(): Certificate[] { return structuredClone(this.certificates); }
  get encodedHistory(): Readonly<{ json: string; hash: string }> {
    if (!this.encoded) {
      const json = JSON.stringify(this.certificates);
      this.encoded = Object.freeze({ json, hash: createHash('sha256').update(json).digest('hex') });
    }
    return this.encoded;
  }
  get savedBallots(): Record<string, string> { return { ...this.ballots }; }
  hasFinalized(proposal: Proposal): boolean {
    const certificate = this.certificates[proposal.body.epoch - 1];
    return !!certificate && digest(certificate.proposal) === digest(proposal);
  }
  has(key: PeerKey): boolean { return this.roster.members.some(member => member.key === key); }
  checkProposal(candidate: unknown): Proposal {
    if (this.frozen) throw new Error('Membership is frozen after conflicting certified history');
    return validateProposal(this.roster, candidate);
  }
  checkVote(proposal: Proposal, candidate: unknown): Vote {
    this.checkProposal(proposal);
    const vote = VoteSchema.parse(candidate);
    if (!this.has(vote.key) || (!this.roster.locked && vote.key !== this.roster.creator) ||
      !verify(VOTE_DOMAIN, { proposalHash: digest(proposal), approve: vote.approve }, vote.signature, vote.key)) throw new Error('Invalid membership vote');
    return vote;
  }
  propose(identity: Identity, action: MembershipAction): Proposal {
    if (this.frozen) throw new Error('Membership is frozen after conflicting certified history');
    if (!this.has(identity.key) || (!this.roster.locked && identity.key !== this.roster.creator)) throw new Error('Cook is not allowed to propose membership changes');
    validateAction(this.roster, ActionSchema.parse(action));
    const body = { kitchenId: this.roster.kitchenId, epoch: this.roster.epoch + 1, previous: digest(this.roster), action, proposer: identity.key };
    return { body, signature: sign(PROPOSAL_DOMAIN, body, identity) };
  }
  async vote(identity: Identity, candidate: unknown, approve: boolean, persist: (ballots: Record<string, string>) => Promise<void>): Promise<Vote> {
    if (this.frozen || !this.has(identity.key)) throw new Error('Cook cannot vote in this kitchen');
    const proposal = validateProposal(this.roster, candidate);
    if (!this.roster.locked && identity.key !== this.roster.creator) throw new Error('Creator approval is required during setup');
    const proposalHash = digest(proposal), ballot = digest({ proposalHash, approve });
    const epoch = String(proposal.body.epoch);
    if (this.ballots[epoch] && this.ballots[epoch] !== ballot) throw new Error('Already voted at this membership epoch');
    this.ballots[epoch] = ballot;
    await persist(this.savedBallots);
    return { key: identity.key, approve, signature: sign(VOTE_DOMAIN, { proposalHash, approve }, identity) };
  }
  certify(proposal: Proposal, votes: Vote[]): Certificate {
    const certificate = CertificateSchema.parse({ proposal, votes });
    nextRoster(this.roster, certificate);
    return certificate;
  }
  importHistory(candidate: unknown): boolean {
    if (this.frozen) throw new Error('Membership is frozen after conflicting certified history');
    const history = HistorySchema.parse(candidate);
    if (Buffer.byteLength(JSON.stringify(history)) > MAX_HISTORY_BYTES) throw new Error('Membership history exceeds supported limit');
    const text = history.map(certificate => JSON.stringify(certificate));
    let shared = 0;
    while (shared < Math.min(history.length, this.certificates.length) && text[shared] === this.certificateText[shared]) shared++;
    if (shared === history.length) return false;
    const append = shared === this.certificates.length;
    let next = append ? this.roster : initialRoster(this.invite);
    const states = append ? [...this.rosterDigests] : [];
    for (let i = append ? shared : 0; i < history.length; i++) {
      next = nextRoster(next, history[i]!);
      const state = digest(next); states.push(state);
      if (i < this.certificates.length && state !== this.rosterDigests[i]) { this.frozen = true; throw new Error('Conflicting certified membership history'); }
    }
    if (history.length < this.certificates.length) return false;
    if (history.length === this.certificates.length) return false;
    this.roster = next; this.certificates = history; this.certificateText = text; this.rosterDigests = states; delete this.encoded;
    return true;
  }
  commit(candidate: Certificate): void {
    if (this.frozen) throw new Error('Membership is frozen after conflicting certified history');
    if (this.certificates.length >= MAX_HISTORY_ENTRIES) throw new Error('Membership history exceeds supported limit');
    const certificate = CertificateSchema.parse(candidate);
    const history = [...this.certificates, certificate];
    if (Buffer.byteLength(JSON.stringify(history)) > MAX_HISTORY_BYTES) throw new Error('Membership history exceeds supported limit');
    const next = nextRoster(this.roster, certificate);
    this.roster = next; this.certificates = history;
    this.certificateText.push(JSON.stringify(certificate)); this.rosterDigests.push(digest(next)); delete this.encoded;
  }
}
