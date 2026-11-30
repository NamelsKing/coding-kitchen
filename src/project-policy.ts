import { z } from 'zod';

export const ProjectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Use a lowercase project ID (letters, numbers, dots, underscores or hyphens; no paths)');
const PeerKey = z.string().regex(/^[a-f0-9]{64}$/);
const Scope = z.object({ projects: z.array(ProjectIdSchema).max(64), questions: z.boolean(), files: z.boolean() }).strict();
export const ProjectPolicySchema = z.object({
  version: z.literal(1),
  rules: z.array(z.object({ requester: PeerKey, projects: z.array(ProjectIdSchema).max(64), questions: z.boolean(), files: z.boolean() }).strict()).max(128),
  kitchen: Scope.optional(),
  localSources: z.array(z.object({ projectId: ProjectIdSchema, registration: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(64).optional(),
  denied: z.array(z.object({ requester: PeerKey, projects: z.array(ProjectIdSchema).max(64), questions: z.boolean(), files: z.boolean() }).strict()).max(128).optional(),
}).strict().superRefine((policy, ctx) => {
  if (policy.localSources && new Set(policy.localSources.map(s => s.projectId)).size !== policy.localSources.length) ctx.addIssue({ code: 'custom', message: 'Duplicate local source ID' });
  if (policy.denied && (new Set(policy.denied.map(r => r.requester)).size !== policy.denied.length || policy.denied.some(r => new Set(r.projects).size !== r.projects.length))) ctx.addIssue({ code: 'custom', message: 'Duplicate denial rule' });
  if (new Set(policy.rules.map(rule => rule.requester)).size !== policy.rules.length) ctx.addIssue({ code: 'custom', message: 'Duplicate requester rule' });
  if (policy.rules.some(rule => new Set(rule.projects).size !== rule.projects.length)) ctx.addIssue({ code: 'custom', message: 'Duplicate project ID' });
  if (policy.kitchen && new Set(policy.kitchen.projects).size !== policy.kitchen.projects.length) ctx.addIssue({ code: 'custom', message: 'Duplicate kitchen project ID' });
});
export type ProjectPolicy = z.infer<typeof ProjectPolicySchema>;
export type ProjectRule = ProjectPolicy['rules'][number];
export const denyAllProjects = (): ProjectPolicy => ({ version: 1, rules: [] });

/** Caller must authenticate current membership. IDs never grant access to host paths. */
export function projectAllowed(policy: ProjectPolicy, requester: string, kind: 'question' | 'code' | 'files', projectId?: string): boolean {
  const denied = policy.denied?.find(rule => rule.requester === requester);
  if (denied && (kind === 'question' ? denied.questions : kind === 'files' ? denied.files : !!projectId && denied.projects.includes(projectId))) return false;
  const rule = policy.rules.find(rule => rule.requester === requester);
  return [rule, policy.kitchen].some(scope => scope && (kind === 'question' ? scope.questions : kind === 'files' ? scope.files : !!projectId && scope.projects.includes(projectId)));
}
export function hasProjectGrants(policy: ProjectPolicy): boolean { return [...policy.rules, policy.kitchen].some(rule => rule && (rule.projects.length || rule.questions || rule.files)); }
/** Explicit local opt-in. Turning a scope off also removes older per-requester grants. */
export function setKitchenScope(policy: ProjectPolicy, kind: 'question' | 'code' | 'files', enabled: boolean, projectId?: string): ProjectPolicy {
  const next = ProjectPolicySchema.parse(policy);
  const scope = next.kitchen ??= { projects: [], questions: false, files: false };
  if (kind === 'code') {
    const id = ProjectIdSchema.parse(projectId);
    scope.projects = enabled ? [...new Set([...scope.projects, id])] : scope.projects.filter(p => p !== id);
    if (!enabled) for (const rule of next.rules) rule.projects = rule.projects.filter(p => p !== id);
  } else {
    const field = kind === 'question' ? 'questions' : 'files'; scope[field] = enabled;
    if (!enabled) for (const rule of next.rules) rule[field] = false;
  }
  return ProjectPolicySchema.parse(next);
}
export function editProjectRule(policy: ProjectPolicy, requester: string, edit: (rule: ProjectRule) => void): ProjectPolicy {
  PeerKey.parse(requester);
  const next = ProjectPolicySchema.parse(policy), rule = next.rules.find(item => item.requester === requester) ?? { requester, projects: [], questions: false, files: false };
  if (!next.rules.includes(rule)) next.rules.push(rule);
  edit(rule);
  next.rules = next.rules.filter(rule => rule.projects.length || rule.questions || rule.files);
  return ProjectPolicySchema.parse(next);
}

/** Explicit per-member decisions override a shared kitchen scope. */
export function setRequesterPermission(policy: ProjectPolicy, requester: string, kind: 'code' | 'question' | 'files', enabled: boolean, projectId?: string): ProjectPolicy {
  const id = kind === 'code' ? ProjectIdSchema.parse(projectId) : undefined;
  const next = editProjectRule(policy, requester, rule => {
    if (kind === 'code') rule.projects = enabled ? [...new Set([...rule.projects, id!])] : rule.projects.filter(p => p !== id);
    else rule[kind === 'question' ? 'questions' : 'files'] = enabled;
  });
  const denied = next.denied ??= [], rule = denied.find(r => r.requester === requester) ?? { requester, projects: [], questions: false, files: false };
  if (!denied.includes(rule)) denied.push(rule);
  if (kind === 'code') rule.projects = enabled ? rule.projects.filter(p => p !== id) : [...new Set([...rule.projects, id!])];
  else rule[kind === 'question' ? 'questions' : 'files'] = !enabled;
  next.denied = denied.filter(r => r.projects.length || r.questions || r.files);
  return ProjectPolicySchema.parse(next);
}

/** Separate local consent for disclosing committed cook source to authorized requesters. */
export function setLocalSource(policy: ProjectPolicy, projectId: string, enabled: boolean, registration?: string): ProjectPolicy {
  ProjectIdSchema.parse(projectId);
  const next = ProjectPolicySchema.parse(policy), current = (next.localSources ?? []).filter(source => source.projectId !== projectId);
  if (enabled) current.push({ projectId, registration: z.string().regex(/^[a-f0-9]{64}$/).parse(registration) });
  next.localSources = current;
  return ProjectPolicySchema.parse(next);
}
