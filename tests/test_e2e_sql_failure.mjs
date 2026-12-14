// The browser tests' SQL endpoint names a failure with a fixed word in the CI log (e2e/sql-failure.mjs).
// Contract: the word never carries the error text, which can quote the statement or a row value.
// Bug this catches: a kind that returns part of the message, or copies an error name that holds data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlFailureKind} from '../e2e/sql-failure.mjs';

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
