/**
 * Tells the CI job `Checks against PostgreSQL 17` whether a pull request changes
 * only documentation, so it can leave out the test suite
 * (.github/workflows/deploy.yml). A pull request into main, a run on main and a
 * manual run never ask. Any path not listed here, or any error, runs everything.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** No test or script opens these; tests/ci-scope.test.js fails if one starts to. */
const DOCUMENTATION = [/^[^/]+\.md$/, /^docs\/.*\.md$/];

/** @param files every path the pull request adds, changes or deletes. */
export function docsOnly(files) {
  return files.length > 0 && files.every(file => DOCUMENTATION.some(path => path.test(file)));
}

/**
 * GitHub checks out the merge of the pull request into its base, so comparing
 * it with its first parent gives the whole pull request, not its last commit.
 */
export function changedFiles({ cwd, headSha }) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const [merge, base, head, ...others] = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ');
  if (!base || head !== headSha || others.length) throw new Error('the checkout is not the merge of this pull request');
  // Without renames, a source file moved into docs/ is listed under its old path too.
  return git('diff', '--name-only', '--no-renames', '-z', base, merge).split('\0').filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let skip = false;
  try {
    const files = changedFiles({ cwd: process.cwd(), headSha: process.env.PR_HEAD_SHA });
    console.log(`This pull request changes ${files.length} file(s):\n${files.map(file => `  ${file}`).join('\n')}`);
    skip = docsOnly(files);
  } catch (error) {
    console.log(`Could not compare this pull request with its base: ${error.message}`);
  }
  console.log(skip
    ? '::notice::Test suite skipped: this pull request changes only documentation, which no test reads.'
    : 'Test suite: runs.');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `docs_only=${skip}\n`);
}
