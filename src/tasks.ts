import { z } from 'zod';
const Key = z.string().regex(/^[a-f0-9]{64}$/);
const Base = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const TaskSchema = z.object({
  id: z.string().uuid(), attempt: z.string().uuid(), requester: Key, worker: Key.optional(),
  kind: z.enum(['question', 'code']), title: z.string().max(120), shareTitle: z.boolean(),
  state: z.enum(['queued', 'offered', 'cooking', 'done', 'declined', 'cancelled', 'interrupted', 'failed']),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
  prompt: z.string().max(131_072).optional(), text: z.string().max(2 * 1024 * 1024), note: z.string().max(32_768),
  repository: z.string().optional(), baseCommit: Base.optional(),
  sourcePath: z.string().optional(), checkpointPath: z.string().optional(), resultPath: z.string().optional(), stagedPath: z.string().optional(),
  workspace: z.object({ directory: z.string(), baseline: Base, taskId: z.string().uuid(), baseCommit: Base }).optional(),
  timeoutMs: z.number().int().min(100).max(3_600_000),
}).strict();
export type Task = z.infer<typeof TaskSchema>;
const Envelope = { taskId: z.string().uuid(), attempt: z.string().uuid() };
export const TaskMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.offer'), ...Envelope, kind: z.enum(['question', 'code']), title: z.string().max(120),
    baseCommit: Base.optional(), createdAt: z.string().datetime(), timeoutMs: z.number().int().min(100).max(3_600_000) }).strict(),
  z.object({ type: z.literal('task.claim'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.accept'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.decline'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.payload'), ...Envelope, prompt: z.string().max(131_072), checkpoint: z.boolean(), note: z.string().max(32_768) }).strict(),
  z.object({ type: z.literal('task.stream'), ...Envelope, text: z.string().max(65_536) }).strict(),
  z.object({ type: z.literal('task.result'), ...Envelope, text: z.string().max(131_072), completed: z.boolean(), artifact: z.boolean(), note: z.string().max(4096) }).strict(),
  z.object({ type: z.literal('task.cancel'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.checkpoint.request'), ...Envelope }).strict(),
  z.object({ type: z.literal('task.checkpoint'), ...Envelope, note: z.string().max(32_768), artifact: z.boolean() }).strict(),
]);
export const TransferMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('transfer.start'), ...Envelope, id: z.string().uuid(), kind: z.enum(['source', 'checkpoint', 'result']),
    size: z.number().int().positive().max(16 * 1024 * 1024), sha256: Key }).strict(),
  z.object({ type: z.literal('transfer.chunk'), id: z.string().uuid(), index: z.number().int().nonnegative(), data: z.string().max(24_000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict(),
  z.object({ type: z.literal('transfer.end'), id: z.string().uuid() }).strict(),
]);
