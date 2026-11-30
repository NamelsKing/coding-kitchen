import { z } from 'zod';
import { RecipeWorktreeSchema } from './recipe-worktree.js';
import { RouteSelectionSchema } from './project-router.js';
import { ProjectIdSchema } from './project-policy.js';
const Key = z.string().regex(/^[a-f0-9]{64}$/);
const Base = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const TaskSchema = z.object({
  id: z.string().uuid(), attempt: z.string().uuid(), requester: Key, worker: Key.optional(),
  kind: z.enum(['question', 'code', 'files', 'auto']), title: z.string().max(120), shareTitle: z.boolean(),
  projectId: ProjectIdSchema.optional(),
  sourceRegistration: Key.optional(), repositoryRegistration: Key.optional(),
  sourceOwner: z.object({ key: Key, projectId: ProjectIdSchema, baseCommit: Base, sourceHash: Key }).strict().optional(),
  autoRoute: z.boolean().optional(), routing: RouteSelectionSchema.optional(),
  accepted: z.boolean().optional(), stage: z.number().int().min(1).max(64).optional(), closed: z.boolean().optional(),
  recipeWorktree: RecipeWorktreeSchema.optional(),
  application: z.object({ state: z.enum(['pending', 'applied', 'conflict']), digest: Key, commit: Base.optional(), backup: z.string().optional(), error: z.string().max(1000).optional() }).strict().optional(),
  history: z.array(z.object({ stage: z.number().int().min(1).max(64), attempt: z.string().uuid(), text: z.string().max(2000), state: z.string().max(20) }).strict()).max(63).optional(),
  state: z.enum(['queued', 'offered', 'cooking', 'done', 'declined', 'cancelled', 'interrupted', 'failed']),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
  prompt: z.string().max(131_072).optional(), text: z.string().max(2 * 1024 * 1024), note: z.string().max(32_768),
  repository: z.string().optional(), baseCommit: Base.optional(),
  sourcePath: z.string().optional(), checkpointPath: z.string().optional(), checkpointCandidatePath: z.string().optional(), resultPath: z.string().optional(), stagedPath: z.string().optional(),
  responsePath: z.string().optional(), fileWorkspacePath: z.string().optional(), resultInfo: z.string().max(65_536).optional(),
  peerOffline: z.boolean().optional(), awaitingReassignment: z.boolean().optional(), checkpointRequested: z.boolean().optional(),
  delivery: z.object({ kind: z.enum(['result', 'checkpoint']), digest: Key, completed: z.boolean(), artifact: z.boolean(), note: z.string().max(32_768), acknowledged: z.boolean(), discarded: z.boolean().optional() }).strict().optional(),
  receipts: z.array(z.object({ attempt: z.string().uuid(), worker: Key, digest: Key }).strict()).max(8).optional(),
  workspace: z.object({ directory: z.string(), baseline: Base, taskId: z.string().uuid(), baseCommit: Base, trustedGit: z.string().optional() }).optional(),
  timeoutMs: z.number().int().min(100).max(3_600_000),
}).strict();
export type Task = z.infer<typeof TaskSchema>;
const Envelope = { taskId: z.string().uuid(), attempt: z.string().uuid() };
export const TaskMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.offer'), ...Envelope, kind: z.enum(['question', 'code', 'files', 'auto']), title: z.string().max(120),
    projectId: ProjectIdSchema.optional(), stage: z.number().int().min(1).max(64).optional(),
    baseCommit: Base.optional(), createdAt: z.string().datetime(), timeoutMs: z.number().int().min(100).max(3_600_000) }).strict(),
  z.object({ type: z.literal('recipe.close'), ...Envelope, stage: z.number().int().min(1).max(64) }).strict(),
  z.object({ type: z.literal('task.route'), ...Envelope, selection: RouteSelectionSchema }).strict(),
  z.object({ type: z.literal('task.claim'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.accept'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.decline'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.policy.denied'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.payload'), ...Envelope, prompt: z.string().max(131_072), checkpoint: z.boolean(), note: z.string().max(32_768) }).strict(),
  z.object({ type: z.literal('task.stream'), ...Envelope, text: z.string().max(65_536) }).strict(),
  z.object({ type: z.literal('task.result'), ...Envelope, text: z.string().max(131_072), completed: z.boolean(), artifact: z.boolean(), note: z.string().max(4096), digest: Key.optional() }).strict(),
  z.object({ type: z.literal('task.delivery.offer'), ...Envelope, digest: Key }).strict(),
  z.object({ type: z.literal('task.delivery.ready'), ...Envelope, digest: Key }).strict(),
  z.object({ type: z.literal('task.delivery.reject'), ...Envelope, digest: Key, reason: z.enum(['superseded', 'cancelled']) }).strict(),
  z.object({ type: z.literal('task.delivery.ack'), ...Envelope, digest: Key }).strict(),
  z.object({ type: z.literal('task.ping'), ...Envelope, nonce: z.string().uuid() }).strict(),
  z.object({ type: z.literal('task.pong'), ...Envelope, nonce: z.string().uuid(), state: z.enum(['working', 'ready', 'complete', 'idle', 'superseded']) }).strict(),
  z.object({ type: z.literal('task.cancel'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.checkpoint.request'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.checkpoint'), ...Envelope, note: z.string().max(32_768), artifact: z.boolean(), digest: Key.optional() }).strict(),
]);
export const TransferMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('transfer.start'), ...Envelope, id: z.string().uuid(), kind: z.enum(['source', 'checkpoint', 'result', 'response']),
    size: z.number().int().positive().max(16 * 1024 * 1024), sha256: Key }).strict(),
  z.object({ type: z.literal('transfer.chunk'), id: z.string().uuid(), index: z.number().int().nonnegative(), data: z.string().max(24_000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict(),
  z.object({ type: z.literal('transfer.end'), id: z.string().uuid() }).strict(),
]);
