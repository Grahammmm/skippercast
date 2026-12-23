#!/usr/bin/env node
// Publish the public record (docs/public-record.md). The branch `public-record` is the record: ordinary commits, never forced, so
// a call that is changed or removed shows in its history. The data branch and R2, which the site reads, get a copy.
//   node scripts/publish_public_record.mjs save --from 2027-01-22    write what is due and push it to `public-record`
//   node scripts/publish_public_record.mjs copy                      bring the data branch and R2 up to date, on every run
// `save` stops before it writes anything when a saved file is missing or differs, there or in the copy.
import {execFileSync} from 'node:child_process';
import {appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {morningHours} from '../server/public-record.ts';
import {run} from './public_record.mjs';

const BRANCH = 'refs/heads/public-record', RECORD = 'var/record', DATA = 'var/published', COPY = DATA + '/public-record';
const DAY_FILE = /^(calls|outcomes)\/(\d{4}-\d{2}-\d{2})\.json$/;
const BOT = {GIT_AUTHOR_NAME: 'github-actions[bot]', GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com', GIT_COMMITTER_NAME: 'github-actions[bot]', GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com'};
/** A push is given this many seconds, and none starts later than that before 6 am. */
const PUSH = 60;

const shell = root => (command, ...args) => execFileSync(command, args, {cwd: root, stdio: 'inherit'});
const pause = seconds => new Promise(done => setTimeout(done, seconds * 1000));
/** Git on the checkout's own repository, with the record's folder as its files and an index of its own. */
function gitIn(root) {
  const repository = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {cwd: root, encoding: 'utf8'}).trim(), folder = resolve(root, RECORD);
  return (...args) => execFileSync('git', ['--git-dir', repository, '--work-tree', folder, ...args], {cwd: folder, encoding: 'utf8', timeout: PUSH * 1000, maxBuffer: 2 ** 28, env: {...process.env, ...BOT, GIT_INDEX_FILE: join(repository, 'public-record-index')}}).trim();
}
/** The day files of a commit or tree: path to blob. */
const dayFiles = (git, tree) => new Map(git('ls-tree', '-r', tree).split('\n').map(line => line.split(/[ \t]/)).filter(row => DAY_FILE.test(row[3])).map(row => [row[3], row[2]]));

/** Put the record as it is on GitHub into var/record. Returns its commit, or null before the first one. */
function load(root, git) {
  rmSync(resolve(root, RECORD), {recursive: true, force: true}); mkdirSync(resolve(root, RECORD), {recursive: true});
  const head = git('ls-remote', 'origin', BRANCH).split('\t')[0] || null;
  if (head) git('fetch', '-q', 'origin', BRANCH);
  git('read-tree', ...head ? [head] : ['--empty']);
  if (head) git('checkout-index', '-a', '-f');
  return head;
}
/** Every day file must still be what was first saved, in the record and in the copy. */
function check(root, git, head) {
  const now = head ? dayFiles(git, head) : new Map(), wrong = [];
  const added = head ? git('log', '--reverse', '--format=', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=A', head).split('\n') : [], first = new Map();
  for (const line of added) { const [, , , blob, , path] = line.split(/[ \t]/); if (DAY_FILE.test(path) && !first.has(path)) first.set(path, blob); }
  for (const [path, blob] of first) if (now.get(path) !== blob) wrong.push(`${path} ${now.has(path) ? 'was changed after it was saved' : 'is gone'}`);
  for (const kind of ['calls', 'outcomes']) { const folder = resolve(root, COPY, kind); for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    const path = `${kind}/${name}`, saved = now.get(path);
    if (!saved) wrong.push(`${path} is on the data branch and not in the record`); else if (git('hash-object', '--no-filters', join(folder, name)) !== saved) wrong.push(`${path} differs on the data branch`);
  } }
  if (wrong.length) throw Error(`The public record was changed, so nothing is published: ${wrong.join('; ')}`);
}

/** Write what is due and push it. A call goes out only while its morning is still ahead. Returns how many calls the record holds. */
export async function save({root = '.', from, now = () => Date.now() / 1000, sh = shell(root), wait = pause, log = console.log, ...sources}) {
  mkdirSync(resolve(root, RECORD), {recursive: true});
  const git = gitIn(root);
  sh('bash', 'scripts/publish_branch_snapshot.sh', '--load', 'data', DATA);
  for (let attempt = 1; attempt <= 4; attempt++) {
    const head = load(root, git);
    check(root, git, head);
    await run({archive: resolve(root, RECORD), from, now, log, ...sources});
    git('add', '-A', '.');
    const tree = git('write-tree'), files = dayFiles(git, tree), calls = [...files.keys()].filter(path => path.startsWith('calls/')).length;
    if (tree === (head ? git('rev-parse', head + '^{tree}') : git('hash-object', '-t', 'tree', '/dev/null'))) return calls;
    const saved = head ? dayFiles(git, head) : new Map(), fresh = [...files.keys()].filter(path => !saved.has(path));
    const commit = git('commit-tree', tree, ...head ? ['-p', head] : [], '-m', `Public record: ${fresh.join(', ') || 'summary'}`);
    const late = fresh.map(path => DAY_FILE.exec(path)).find(m => m[1] === 'calls' && now() >= morningHours(m[2])[0] - PUSH);
    // The rest is written again without it: from here on the script refuses that call.
    if (late) { log(`::warning title=Public record::The morning of ${late[2]} began before its call was published. No call: late.`); continue; }
    try { git('push', '-q', 'origin', `${commit}:${BRANCH}`); log(`Saved ${fresh.join(', ') || 'the summary'} as ${commit.slice(0, 12)}.`); return calls; }
    catch (error) { log(`::warning title=Public record::The push failed (${String(error.stderr || error.message).trim().split('\n')[0]}); trying again.`); await wait(attempt * 10); }
  }
  throw Error('The public record could not be pushed. The next run tries again.');
}

/** Bring the data branch and R2 up to date with var/record. Both skip what they already hold, so a copy that failed is made good by the next run. */
export async function copy({root = '.', sh = shell(root), wait = pause}) {
  for (let attempt = 1; ; attempt++) {
    cpSync(resolve(root, RECORD), resolve(root, COPY), {recursive: true});
    sh('python', 'scripts/withhold_catch.py', DATA);
    sh('python', 'scripts/data_branch_census.py', DATA);
    // Other jobs publish the same branch with a lease. On a lost race, load their commit and lay the record over it.
    try { sh('bash', 'scripts/publish_branch_snapshot.sh', 'data', DATA, 'Public record of evening calls'); break; }
    catch (error) { if (attempt >= 3) throw error; await wait(attempt * 20); sh('bash', 'scripts/publish_branch_snapshot.sh', '--load', 'data', DATA); }
  }
  sh('bash', 'scripts/publish_branch_r2.sh', DATA, 'data');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {from: {type: 'string'}}});
  if (positionals[0] === 'save') { const calls = await save(values); if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `calls=${calls}\n`); }
  else if (positionals[0] === 'copy') await copy({});
  else throw Error('Say save or copy');
}
