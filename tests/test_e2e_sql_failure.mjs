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
});
