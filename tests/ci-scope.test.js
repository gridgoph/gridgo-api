import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedFiles, docsOnly } from '../scripts/ci-scope.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts/ci-scope.mjs');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('only root and docs/ Markdown counts as documentation', () => {
  assert.equal(docsOnly(['README.md', 'AGENTS.md', 'docs/EXPRESS_API.md', 'docs/deep/er/guide.md']), true);
  for (const file of ['src/server.js', 'src/seed-assets/starters/NOTICE.md', 'tests/fixtures/pdf-fonts/README.md',
    'docs/picture.png', 'docs/example.js', 'docs', 'README.md.js', 'package.json', 'migrations/1_x.js', 'Dockerfile',
    '.github/workflows/deploy.yml', '.github/README.md', 'scripts/ci-scope.mjs', 'new-folder/docs/guide.md']) {
    assert.equal(docsOnly([file]), false, file);
    assert.equal(docsOnly(['README.md', file, 'docs/EXPRESS_API.md']), false, `${file} among documents`);
  }
  assert.equal(docsOnly([]), false, 'no files');
});

test('no test or script names a document that skips the suite', () => {
  const tracked = git(root, 'ls-files').split('\n');
  const documents = tracked.filter(file => docsOnly([file])).map(file => file.split('/').at(-1));
  assert.ok(documents.length > 50);
  // Comments may name a contract. A quoted name is a file somebody opens.
  const quoted = new RegExp(`["'\`](?:[^"'\`\\s]*/)?(?:${documents.join('|').replaceAll('.', '\\.')})["'\`]`);
  assert.match("readFile('docs/EXPRESS_API.md')", quoted);
  const code = tracked.filter(file => /^(tests|scripts)\/.*\.m?js$/.test(file) && !file.includes('ci-scope'));
  for (const file of code) assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), quoted, `${file} opens a document: take it off the list`);
});

/** Merges a branch with one commit per change into dev, as GitHub does for a pull request. */
function pullRequest(t, ...changes) {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, body) => { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), body); };
  const commit = message => { git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '--allow-empty', '-m', message); };
  git(cwd, 'init', '-q', '-b', 'dev');
  write('README.md', 'readme\n'); write('src/a.js', 'export const a = 1;\n'); commit('base');
  git(cwd, 'checkout', '-q', '-b', 'change');
  for (const change of changes) { change({ cwd, write }); commit('change'); }
  const headSha = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'checkout', '-q', 'dev');
  write('lib/later.js', '// dev moved on\n'); commit('not part of the pull request');
  git(cwd, 'merge', '-q', '--no-ff', '-m', 'merge', 'change');
  return { cwd, headSha };
}

function answer({ cwd, headSha }) {
  const output = join(cwd, '.git', 'output');
  writeFileSync(output, '');
  const log = execFileSync(process.execPath, [script], { cwd, encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: output, PR_HEAD_SHA: headSha } });
  return { output: readFileSync(output, 'utf8'), log };
}

test('a pull request of documents alone skips the suite and says why', t => {
  const { output, log } = answer(pullRequest(t, ({ write }) => write('README.md', 'new\n'), ({ write }) => write('docs/a b.md', 'x\n')));
  assert.equal(output, 'docs_only=true\n');
  assert.match(log, /changes 2 file\(s\):\n {2}README\.md\n {2}docs\/a b\.md\n::notice::Test suite skipped/);
});

test('the whole pull request is compared, not its last commit', t => {
  const pr = pullRequest(t, ({ write }) => write('src/a.js', 'changed\n'), ({ write }) => write('README.md', 'new\n'));
  assert.deepEqual(changedFiles(pr), ['README.md', 'src/a.js']);
  assert.equal(answer(pr).output, 'docs_only=false\n');
});

test('a source file moved into docs/ runs the suite', t => {
  const pr = pullRequest(t, ({ cwd }) => { mkdirSync(join(cwd, 'docs')); git(cwd, 'mv', 'src/a.js', 'docs/a.md'); });
  assert.equal(answer(pr).output, 'docs_only=false\n');
});

test('a comparison that fails runs the suite', t => {
  const pr = pullRequest(t, ({ write }) => write('README.md', 'new\n'));
  for (const headSha of ['0'.repeat(40), '']) {
    const { output, log } = answer({ ...pr, headSha });
    assert.equal(output, 'docs_only=false\n');
    assert.match(log, /Could not compare/);
  }
  const base = git(pr.cwd, 'rev-parse', 'HEAD^1');
  rmSync(join(pr.cwd, '.git/objects', base.slice(0, 2), base.slice(2)));
  assert.equal(answer(pr).output, 'docs_only=false\n', 'the base commit is missing');
});

test('only a pull request that is not into main can skip, and only the suite and its tools', () => {
  const workflow = readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8');
  const steps = workflow.split(/^ {6}- /m);
  const scope = steps.find(step => step.includes('run: node scripts/ci-scope.mjs'));
  assert.match(scope, /^ {8}if: github\.event_name == 'pull_request' && github\.base_ref != 'main'$/m);
  assert.match(scope, /^ {8}continue-on-error: true$/m);
  const skippable = steps.filter(step => step.includes('docs_only'));
  assert.equal(skippable.length, 2);
  for (const step of skippable) assert.match(step, /^ {8}if: steps\.scope\.outputs\.docs_only != 'true'$/m);
  assert.match(skippable[0], /apt-get install/);
  assert.match(skippable[1], /npm test/);
});
