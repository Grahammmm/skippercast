#!/usr/bin/env node
// Publish the public record (docs/public-record.md). The branch `public-record` is the record: ordinary commits, never forced, so
// a call that is changed or removed shows in its history. The data branch and R2, which the site reads, get a copy.
//   node scripts/publish_public_record.mjs save --from 2027-01-22    write what is due and push it to `public-record`
//   node scripts/publish_public_record.mjs copy                      bring the data branch and R2 up to date, on every run
// `save` stops before it writes anything when a saved file is missing or differs, there or in the copy.
// `public-record-seen` names the last commit a run read back from GitHub. It moves only while every new call in it is still in time, so
// it shows afterwards which calls were there before 6 am, and it gives away a `public-record` that was set back.
import {execFileSync} from 'node:child_process';
import {appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {morningHours} from '../server/public-record.ts';
import {AHEAD, KINDS, run, summaryHolds} from './public_record.mjs';

const BRANCH = 'refs/heads/public-record', SEEN = BRANCH + '-seen', RECORD = 'var/record', DATA = 'var/published', COPY = DATA + '/public-record';
const DAY_FILE = /^(calls|outcomes|late)\/(\d{4}-\d{2}-\d{2})\.json$/;
const BOT = {GIT_AUTHOR_NAME: 'github-actions[bot]', GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com', GIT_COMMITTER_NAME: 'github-actions[bot]', GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com'};
/** Git is stopped after this many seconds. */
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

/** Put the record as it is on GitHub into var/record. Returns its commit and the one last read back, null before the first one. */
function load(root, git) {
  rmSync(resolve(root, RECORD), {recursive: true, force: true}); mkdirSync(resolve(root, RECORD), {recursive: true});
  const refs = new Map(git('ls-remote', 'origin', BRANCH, SEEN).split('\n').map(line => line.split('\t').reverse())), head = refs.get(BRANCH) ?? null, seen = refs.get(SEEN) ?? null;
  if (refs.has(BRANCH) || refs.has(SEEN)) git('fetch', '-q', 'origin', ...[BRANCH, SEEN].filter(ref => refs.has(ref)));
  git('read-tree', ...head ? [head] : ['--empty']);
  if (head) git('checkout-index', '-a', '-f');
  return {head, seen};
}
const holds = (git, head, commit) => { try { git('merge-base', '--is-ancestor', commit, head); return true; } catch (error) { if (error.status === 1) return false; throw error; } };
/** Every day file must still be what was first saved, in the record and in the copy, and what was on GitHub once must still be there. */
function check(root, git, head, seen) {
  const now = head ? dayFiles(git, head) : new Map(), wrong = [];
  const added = head ? git('log', '--reverse', '--format=', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=A', head).split('\n') : [], first = new Map();
  for (const line of added) { const [, , , blob, , path] = line.split(/[ \t]/); if (DAY_FILE.test(path) && !first.has(path)) first.set(path, blob); }
  for (const [path, blob] of first) if (now.get(path) !== blob) wrong.push(`${path} ${now.has(path) ? 'was changed after it was saved' : 'is gone'}`);
  if (seen && !(head && holds(git, head, seen))) wrong.push(`the branch was set back: commit ${seen.slice(0, 12)} was on it and is gone`);
  for (const kind of KINDS) { const folder = resolve(root, COPY, kind); for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    const path = `${kind}/${name}`, saved = now.get(path);
    if (!saved) wrong.push(`${path} is on the data branch and not in the record`); else if (git('hash-object', '--no-filters', join(folder, name)) !== saved) wrong.push(`${path} differs on the data branch`);
  } }
  if (wrong.length) throw Error(`The public record was changed, so nothing is published: ${wrong.join('; ')}`);
}

/** Write what is due, push it, and read it back. No push of a call starts from 5:50 on, and one that nobody saw on GitHub before 6 am is
 * marked late. Returns how many calls the record holds. */
export async function save({root = '.', from, now = () => Date.now() / 1000, sh = shell(root), wait = pause, log = console.log, ...sources}) {
  mkdirSync(resolve(root, RECORD), {recursive: true});
  const git = gitIn(root);
  sh('bash', 'scripts/publish_branch_snapshot.sh', '--load', 'data', DATA);
  if (existsSync(resolve(root, COPY)) && !summaryHolds(resolve(root, COPY), from, now())) log('::warning title=Public record::The copy of summary.json on the data branch was not what the saved files give. The copy step puts it right.');
  let failed = 0;
  const push = async (commit, branch) => {
    try { git('push', '-q', 'origin', `${commit}:${branch}`); return true; }
    catch (error) { log(`::warning title=Public record::The push failed (${String(error.stderr || error.message).trim().split('\n')[0]}); trying again.`); await wait(++failed * 10); return false; }
  };
  // After a push it goes round once more: that reads the branch back and finds nothing left to write.
  while (failed < 4) {
    const {head, seen} = load(root, git), read = now();
    check(root, git, head, seen);
    const saved = head ? dayFiles(git, head) : new Map();
    // Without the branch SEEN, the copy on the data branch is the proof: this run hasn't written there yet, and an earlier one did only
    // after it had read every call back or marked it late. An outcome proves nothing, a morning without a call has one too.
    const copied = resolve(root, COPY, 'calls'), before = seen ? dayFiles(git, seen) : new Set(existsSync(copied) ? readdirSync(copied).map(name => 'calls/' + name) : []);
    // Found only now that its morning has begun: taken late by GitHub, or added by somebody afterwards.
    const unseen = [...saved.keys()].map(path => DAY_FILE.exec(path)).filter(m => m[1] === 'calls' && !before.has(m[0]) && read >= morningHours(m[2])[0] && !saved.has(`late/${m[2]}.json`)).map(m => m[2]);
    if (head && head !== seen && !unseen.length && !await push(head, SEEN)) continue;
    await run({archive: resolve(root, RECORD), from, unseen, now, log, ...sources});
    git('add', '-A', '.');
    const tree = git('write-tree'), files = dayFiles(git, tree), calls = [...files.keys()].filter(path => path.startsWith('calls/')).length;
    if (tree === (head ? git('rev-parse', head + '^{tree}') : git('hash-object', '-t', 'tree', '/dev/null'))) return calls;
    const fresh = [...files.keys()].filter(path => !saved.has(path));
    const commit = git('commit-tree', tree, ...head ? ['-p', head] : [], '-m', `Public record: ${fresh.join(', ') || 'summary'}`);
    const late = fresh.map(path => DAY_FILE.exec(path)).find(m => m[1] === 'calls' && now() >= morningHours(m[2])[0] - AHEAD);
    // The rest is written again without it: from here on the script refuses that call.
    if (late) { log(`::warning title=Public record::It is too close to 6 am to publish the call of ${late[2]}. No call: late.`); continue; }
    if (await push(commit, BRANCH)) log(`Saved ${fresh.join(', ') || 'the summary'} as ${commit.slice(0, 12)}.`);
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
