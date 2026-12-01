import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {parse} from 'yaml';

const root = fileURLToPath(new URL('../', import.meta.url));
const guard = join(root, '.github/scripts/verify-release.mjs');

function fixture(t: {after: (fn: () => void) => void}) {
  const cwd = mkdtempSync(join(tmpdir(), 'kitchen-release-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'},
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release@example.invalid');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({name: 'coding-kitchen', version: '1.2.3'}));
  git('add', 'package.json');
  git('commit', '-m', 'Initial source');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  const run = (overrides: Record<string, string> = {}) => spawnSync(process.execPath, [guard], {
    cwd, encoding: 'utf8', env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_REPOSITORY: 'NamelsKing/coding-kitchen', GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag',
      GITHUB_REF: 'refs/tags/v1.2.3', GITHUB_REF_NAME: 'v1.2.3', GITHUB_SHA: git('rev-parse', 'HEAD'), ...overrides},
  });
  return {cwd, git, base, run};
}

test('release guard accepts matching main-history lightweight and annotated tags', async t => {
  for (const annotated of [false, true]) await t.test(String(annotated), t => {
    const f = fixture(t);
    f.git('tag', ...(annotated ? ['-a', 'v1.2.3', '-m', 'Release'] : ['v1.2.3']));
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verified v1\.2\.3/);
  });
});

test('release guard accepts a reviewed ancestor of current main', t => {
  const f = fixture(t);
  f.git('tag', 'v1.2.3');
  f.git('commit', '--allow-empty', '-m', 'Later main work');
  f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
  f.git('checkout', '--detach', f.base);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
});

test('release guard rejects an unmerged feature commit', t => {
  const f = fixture(t);
  f.git('checkout', '-b', 'unreviewed');
  f.git('commit', '--allow-empty', '-m', 'Unreviewed source');
  f.git('tag', 'v1.2.3');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must already belong to main history/);
});

test('release guard fails closed without the trusted main ref', t => {
  const f = fixture(t);
  f.git('tag', 'v1.2.3');
  f.git('update-ref', '-d', 'refs/remotes/origin/main');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must already belong to main history/);
});

test('release guard rejects a checkout differing from the tagged commit', t => {
  const f = fixture(t);
  f.git('tag', 'v1.2.3');
  f.git('commit', '--allow-empty', '-m', 'Different checkout');
  f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /tag, checkout and event commit must match/);
});

test('release guard rejects unsafe or inconsistent GitHub event metadata', async t => {
  const cases: Record<string, string>[] = [
    {GITHUB_EVENT_NAME: 'pull_request'},
    {GITHUB_EVENT_NAME: 'pull_request_target'},
    {GITHUB_EVENT_NAME: 'workflow_dispatch'},
    {GITHUB_REPOSITORY: 'outsider/coding-kitchen'},
    {GITHUB_REF_TYPE: 'branch', GITHUB_REF: 'refs/heads/v1.2.3'},
    {GITHUB_REF: 'refs/pull/42/merge'},
    {GITHUB_REF_NAME: 'v1.2.3-rc.1', GITHUB_REF: 'refs/tags/v1.2.3-rc.1'},
    {GITHUB_REF_NAME: 'v01.2.3', GITHUB_REF: 'refs/tags/v01.2.3'},
    {GITHUB_REF_NAME: 'v1.2.3;echo injected'},
    {GITHUB_SHA: ''},
    {GITHUB_SHA: '--help'},
    {GITHUB_SHA: '0'.repeat(40)},
  ];
  for (const overrides of cases) await t.test(JSON.stringify(overrides), t => {
    const f = fixture(t);
    f.git('tag', 'v1.2.3');
    const result = f.run(overrides);
    assert.notEqual(result.status, 0, result.stdout);
  });
});

test('release guard rejects a valid but different event commit', t => {
  const f = fixture(t);
  f.git('commit', '--allow-empty', '-m', 'Next reviewed commit');
  f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
  f.git('tag', 'v1.2.3');
  const result = f.run({GITHUB_SHA: f.base});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /tag, checkout and event commit must match/);
});

test('release guard rejects wrong package name or version', async t => {
  for (const pkg of [{name: 'different-package', version: '1.2.3'}, {name: 'coding-kitchen', version: '1.2.4'}]) {
    await t.test(JSON.stringify(pkg), t => {
      const f = fixture(t);
      writeFileSync(join(f.cwd, 'package.json'), JSON.stringify(pkg));
      f.git('add', 'package.json');
      f.git('commit', '-m', 'Package metadata');
      f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
      f.git('tag', 'v1.2.3');
      const result = f.run();
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must match the coding-kitchen package version/);
    });
  }
});

test('workflow policy isolates PR code from repository writes and release authority', () => {
  const workflows = readdirSync(join(root, '.github/workflows')).map(name => ({
    name, source: readFileSync(join(root, '.github/workflows', name), 'utf8'),
  }));
  assert.deepEqual(workflows.map(w => w.name).sort(), ['ci.yml', 'publish.yml']);
  const allowed = new Set(['actions/checkout', 'actions/setup-node', 'actions/upload-artifact', 'actions/download-artifact']);
  for (const {name, source} of workflows) {
    const workflow = parse(source);
    assert.deepEqual(workflow.permissions, {contents: 'read'});
    assert.doesNotMatch(source, /secrets\.|pull_request_target|workflow_run|self-hosted/);
    assert.deepEqual(Object.keys(workflow.on).sort(), name === 'ci.yml' ? ['pull_request', 'push'] : ['push']);
    for (const [id, job] of Object.entries(workflow.jobs) as [string, any][]) {
      assert.equal(job['runs-on'], 'ubuntu-latest');
      if (name !== 'publish.yml' || id !== 'publish') {
        assert.equal(job.environment, undefined);
        assert.equal(job.permissions, undefined);
      }
      for (const step of job.steps) {
        if (step.uses) {
          const [action, sha] = step.uses.split('@');
          assert.ok(allowed.has(action), step.uses);
          assert.match(sha, /^[a-f0-9]{40}$/);
          if (action === 'actions/checkout') assert.equal(step.with['persist-credentials'], false);
          if (action === 'actions/setup-node') {
            assert.equal(step.with.cache, undefined);
            assert.equal(step.with['package-manager-cache'], false);
          }
        }
      }
    }
  }
  const release = parse(workflows.find(w => w.name === 'publish.yml')!.source);
  assert.deepEqual(release.on, {push: {tags: ['v*']}});
  const verify = release.jobs.verify;
  assert.match(verify.if, /github\.event_name == 'push'/);
  const guardIndex = verify.steps.findIndex((s: any) => s.run?.includes('node .github/scripts/verify-release.mjs'));
  const installIndex = verify.steps.findIndex((s: any) => s.run === 'npm ci');
  assert.ok(guardIndex >= 0 && installIndex > guardIndex);
  assert.match(verify.steps[guardIndex].run, /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  const publisher = release.jobs.publish;
  assert.equal(publisher.needs, 'verify');
  assert.equal(publisher.environment, 'npm');
  assert.deepEqual(publisher.permissions, {contents: 'read', 'id-token': 'write'});
  assert.equal(publisher.if, verify.if);
  assert.equal(publisher.env.NPM_CONFIG_IGNORE_SCRIPTS, 'true');
  assert.ok(!publisher.steps.some((s: any) => s.uses?.startsWith('actions/checkout@')));
  const artifact = publisher.steps.find((s: any) => s.uses?.startsWith('actions/download-artifact@'));
  assert.deepEqual(artifact.with, {name: 'npm-package', path: 'release'});
  for (const step of publisher.steps.filter((s: any) => s.run)) {
    assert.match(step.run, /^npm (install --global npm@\d+\.\d+\.\d+ --ignore-scripts|publish \.\/release\/\*\.tgz --access public --provenance --ignore-scripts)$/);
  }
  assert.match(readFileSync(join(root, '.github/CODEOWNERS'), 'utf8'), /^\* @NamelsKing$/m);
});
