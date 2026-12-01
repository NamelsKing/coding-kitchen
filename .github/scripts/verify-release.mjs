import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const fail = message => { throw new Error(message); };
const git = (...args) => execFileSync('git', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
const {GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: repository, GITHUB_REF_TYPE: type,
  GITHUB_REF: ref, GITHUB_REF_NAME: tag, GITHUB_SHA: sha} = process.env;

if (event !== 'push' || repository !== 'NamelsKing/coding-kitchen' || type !== 'tag') {
  fail('Releases require a tag push in NamelsKing/coding-kitchen');
}
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? '') || ref !== `refs/tags/${tag}`) {
  fail('Release ref must be a stable vX.Y.Z tag');
}
if (!/^[a-f0-9]{40}$/.test(sha ?? '')) fail('Missing or invalid event commit');

const head = git('rev-parse', '--verify', 'HEAD^{commit}');
if (git('rev-parse', '--verify', `${ref}^{commit}`) !== head ||
    git('rev-parse', '--verify', `${sha}^{commit}`) !== head) {
  fail('Release tag, checkout and event commit must match');
}
try {
  git('merge-base', '--is-ancestor', head, 'refs/remotes/origin/main');
} catch {
  fail('Release commit must already belong to main history');
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (pkg.name !== 'coding-kitchen' || tag !== `v${pkg.version}`) {
  fail('Release tag must match the coding-kitchen package version');
}
console.log(`Verified ${tag} at ${head} in main history`);
