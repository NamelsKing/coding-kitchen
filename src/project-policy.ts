import { z } from 'zod';

export const ProjectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Use a lowercase project ID (letters, numbers, dots, underscores or hyphens; no paths)');
const PeerKey = z.string().regex(/^[a-f0-9]{64}$/);
export const ProjectPolicySchema = z.object({
  version: z.literal(1),
  rules: z.array(z.object({ requester: PeerKey, projects: z.array(ProjectIdSchema).max(64), questions: z.boolean(), files: z.boolean() }).strict()).max(128),
}).strict().superRefine((policy, ctx) => {
  if (new Set(policy.rules.map(rule => rule.requester)).size !== policy.rules.length) ctx.addIssue({ code: 'custom', message: 'Duplicate requester rule' });
  if (policy.rules.some(rule => new Set(rule.projects).size !== rule.projects.length)) ctx.addIssue({ code: 'custom', message: 'Duplicate project ID' });
});
export type ProjectPolicy = z.infer<typeof ProjectPolicySchema>;
export type ProjectRule = ProjectPolicy['rules'][number];
export const denyAllProjects = (): ProjectPolicy => ({ version: 1, rules: [] });

/** An ID labels untrusted source, never a host path or proof of its contents. */
export function projectAllowed(policy: ProjectPolicy, requester: string, kind: 'question' | 'code' | 'files', projectId?: string): boolean {
  const rule = policy.rules.find(rule => rule.requester === requester);
  if (!rule) return false;
  return kind === 'question' ? rule.questions : kind === 'files' ? rule.files : !!projectId && rule.projects.includes(projectId);
}
export function hasProjectGrants(policy: ProjectPolicy): boolean { return policy.rules.some(rule => rule.projects.length || rule.questions || rule.files); }
export function editProjectRule(policy: ProjectPolicy, requester: string, edit: (rule: ProjectRule) => void): ProjectPolicy {
  PeerKey.parse(requester);
  const next = ProjectPolicySchema.parse(policy), rule = next.rules.find(item => item.requester === requester) ?? { requester, projects: [], questions: false, files: false };
  if (!next.rules.includes(rule)) next.rules.push(rule);
  edit(rule);
  next.rules = next.rules.filter(rule => rule.projects.length || rule.questions || rule.files);
  return ProjectPolicySchema.parse(next);
}
