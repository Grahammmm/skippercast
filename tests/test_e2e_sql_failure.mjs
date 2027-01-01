// The browser tests' SQL endpoint names a failure with a fixed word in the CI log (e2e/sql-failure.mjs).
// Contract: the word never carries the error text, which can quote the statement or a row value.
// Bug this catches: a kind that returns part of the message, or copies an error name that holds data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlFailureKind, sqlStatementLabel} from '../e2e/sql-failure.mjs';

test('a failed SQL call is named by kind, never by its text', () => {
  const secret = "angler-4471@example.test";
  for (const [message, kind] of [
    [`D1_ERROR: UNIQUE constraint failed: users.email (${secret}): SQLITE_CONSTRAINT`, 'constraint'],
    [`D1_ERROR: database is locked: SQLITE_BUSY while INSERT INTO users VALUES('${secret}')`, 'database busy'],
    [`D1_ERROR: no such table: ${secret}`, 'missing table or column'],
    [`D1_ERROR: near "${secret}": syntax error at offset 12`, 'SQL syntax'],
    [`Network connection lost. ${secret}`, 'connection lost'],
    ['the local runtime has no Miniflare instance', 'runtime gone'],
    [`something new about ${secret}`, 'other (Error)'],
  ]) {
    const got = sqlFailureKind(Error(message));
    assert.equal(got, kind, message);
    assert.ok(!got.includes(secret));
  }
  assert.equal(sqlFailureKind(new TypeError(`cannot read ${secret}`)), 'other (TypeError)');
  assert.equal(sqlFailureKind(secret), 'other (string)');
  const odd = Error(secret); odd.name = secret;
  assert.equal(sqlFailureKind(odd), 'other (unnamed)');
  // A name made only of letters is still data: the name of a person or a boat must not reach the log.
  const named = Error('row 7 rejected'); named.name = 'Alice';
  assert.equal(sqlFailureKind(named), 'other (unnamed)');
  class SkipperMoreno extends Error { get name() { return 'SkipperMoreno'; } }
  assert.equal(sqlFailureKind(new SkipperMoreno('x')), 'other (unnamed)');
  assert.equal(sqlFailureKind(null), 'other (object)');
  // The endpoint calls this before it sends its 500, so a value that cannot be turned into text must not throw here.
  const symbolic = Error('x'); symbolic.name = Symbol('name');
  assert.equal(sqlFailureKind(symbolic), 'other (unnamed)');
  assert.equal(sqlFailureKind(Object.create(null)), 'other (unnamed)');
});

test('wrapped D1 errors retain a known cause without copying any raw fields', () => {
  const sample = 'angler-4471@example.test';
  const inner = {code: 'SQLITE_LOCKED_SHAREDCACHE', message: sample};
  assert.equal(sqlFailureKind(new Error(`D1_ERROR: ${sample}`, {cause: inner})), 'database busy');
  assert.equal(sqlFailureKind({name: sample, message: `no such column: ${sample}`}), 'missing table or column');
  assert.equal(sqlFailureKind(new Error(`D1_ERROR: ${sample}`)), 'D1 error (unclassified)');
  assert.equal(sqlFailureKind(new Error(`internal error; reference = ${sample}`)), 'runtime internal error');
  const cyclic = new Error(sample); cyclic.cause = cyclic;
  assert.equal(sqlFailureKind(cyclic), 'other (Error)');
});

test('SQLite reasons in error names still classify without revealing arbitrary names', () => {
  const sample = 'angler-4471@example.test';
  const busy = Object.assign(new Error(sample), {name: 'SQLITE_BUSY'});
  const constraint = Object.assign(new Error(sample), {name: 'SQLITE_CONSTRAINT'});
  assert.equal(sqlFailureKind(busy), 'database busy');
  assert.equal(sqlFailureKind(constraint), 'constraint');
  assert.equal(sqlFailureKind(new Error('D1_ERROR', {cause: busy})), 'database busy');
  assert.equal(sqlFailureKind(Object.assign(new Error('failed'), {name: sample})), 'other (unnamed)');
});

test('fleet SQL labels identify the operation and only a known table', () => {
  assert.equal(sqlStatementLabel("UPDATE users SET role='admin' WHERE id='synthetic-id';"), 'UPDATE users');
  assert.equal(sqlStatementLabel("SELECT json_type(pinned_json,'$.passengers_max')\n FROM fleet_vessels WHERE id='synthetic-id'"), 'SELECT fleet_vessels');
  assert.equal(sqlStatementLabel("INSERT INTO fleet_segment_labels (labeller) VALUES ('synthetic-id')"), 'INSERT fleet_segment_labels');
  assert.equal(sqlStatementLabel('SELECT note FROM synthetic_person'), 'unlabelled SQL');
  assert.equal(sqlStatementLabel('SELECT note FROM users_private'), 'unlabelled SQL');
});
