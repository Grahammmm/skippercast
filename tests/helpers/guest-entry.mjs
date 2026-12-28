// The guest entry ships with short names, so a case cannot find one function of it. Take the text the build shortened,
// prove that the served file is that text and nothing else, then print it for the case.
import assert from 'node:assert/strict';
import {transform} from 'esbuild';

export async function printEntry(text, served) {
  // One name stays: the starter looks for the planner's files after it (tests/test_guest_weak_signal.mjs).
  const {code} = await transform(text.replace('const planner=', 'export const planner='),
    {target: 'es2022', charset: 'utf8', legalComments: 'inline', minifyWhitespace: true, minifyIdentifiers: true, minifySyntax: true});
  assert.ok(code === served, 'the served entry is not this text with short names');
  return (await transform(text, {format: 'esm', target: 'es2022', charset: 'utf8'})).code;
}
