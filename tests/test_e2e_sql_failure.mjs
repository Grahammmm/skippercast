// The browser tests' SQL endpoint names a failure with a fixed word in the CI log (e2e/sql-failure.mjs).
// Contract: the word never carries the error text, which can quote the statement or a row value.
// Bug this catches: a kind that returns part of the message, or copies an error name that holds data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {isSqlFailureKind, sqlFailureKind, sqlStatementShape} from '../e2e/sql-failure.mjs';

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
    assert.equal(isSqlFailureKind(got), true);
    assert.equal(isSqlFailureKind(message), false);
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

test('finds allowlisted runtime failures even when the binding wraps them', () => {
  const value = 'private fixture value';
  const assertion = new assert.AssertionError({message: value});
  assert.equal(sqlFailureKind(Error('wrapper', {cause: assertion})), 'runtime assertion');
  const socket = Object.assign(Error(value), {code: 'UND_ERR_SOCKET'});
  assert.equal(sqlFailureKind(new TypeError('fetch failed', {cause: socket})), 'connection lost');
  assert.equal(sqlFailureKind(Error('D1_ERROR', {cause: {message: `no such table: ${value}`}})), 'missing table or column');
  const cycle = Error(value); cycle.cause = cycle;
  assert.equal(sqlFailureKind(cycle), 'other (Error)');
});

test('statement shapes identify fleet SQL without copying values or arbitrary identifiers', () => {
  assert.equal(sqlStatementShape("UPDATE users SET role='new ''secret'' role' WHERE id='users'"),
    'UPDATE users SET role = ? WHERE id = ?');
  assert.equal(sqlStatementShape('SELECT passengers_max,json_type(pinned_json,\'$.passengers_max\') AS pin FROM fleet_vessels WHERE id=1234'),
    'SELECT passengers_max , json_type ( pinned_json , ? ) AS pin FROM fleet_vessels WHERE id = ?');
  assert.equal(sqlStatementShape('/* SELECT secret */ INSERT INTO `private-name` VALUES ("private id", [private text], X\'abcdef\') -- private'),
    'INSERT INTO ? VALUES ( ? , ? , ? )');
  assert.equal(sqlStatementShape("SELECT 'unterminated private users SET role"), 'SELECT ?');
});
