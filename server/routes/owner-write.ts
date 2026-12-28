import type {Context} from 'hono';
import type {AppEnv} from '../env.ts';
import {db, json} from '../http.ts';
import {signInPath} from '../middleware/context.ts';

// Private saves (tests/test_private_api.mjs). Owner is plain text, with no foreign key.
// Signed in → write → close: the deletion batch removes the saved row.
// Signed in → close → write: the INSERT must find the user in the same statement.
// This covers trips, devices, feedback, saved spots and outings, including device refresh.
export const CURRENT_OWNER = 'EXISTS (SELECT 1 FROM users WHERE id=?)';

export const signedOut = (c: Context<AppEnv>) =>
  json({error: 'Sign in again to save changes', signIn: signInPath(c.var.identityProvider)}, 401);

// A refused write may also mean a full list or a missing trip. This read only
// selects the error to show. It never gives permission to write.
export async function closedAccount(c: Context<AppEnv>): Promise<Response | null> {
  const user = await db(c.env).prepare('SELECT 1 FROM users WHERE id=?').bind(c.var.owner).first();
  return user ? null : signedOut(c);
}
