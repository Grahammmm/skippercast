// Charter fleet routes (docs/plans/charter-fleet/design.md § 12, § 16). Mounted
// before the private gate and unconditionally: `app` is a module-level
// singleton and env exists only per request, so the router gates itself. Every
// /api/fleet/* and /api/admin/fleet/* path answers 404 unless FLEET_ENABLED is
// "true" in this request's env; /api/fleet/map/* also needs FLEET_MAP_ENABLED.
// The prefixes are reserved here, ahead of their routes, so later tasks inherit
// the gate.
//
// fleetRouter only gates /api/admin/fleet/* and /api/fleet/map/*: it is mounted
// before the private gate, so it must never register handlers there. Those
// handlers belong in adminRoutes (routes/admin.ts), behind requireUser and
// requireAdmin; only the job routes (/api/fleet/jobs/*, requireFleetJob) live here.
//
//   GET /api/fleet/jobs/ping   job identity check: {ok: true, region}
//   GET /go/<slug>             public outbound link, gated and per-IP limited (fleet/go.ts, CF-34)
//   GET /api/fleet/jobs/snapshot, POST /api/fleet/jobs/registry   CF-11 (server/fleet/jobs.ts)
//   POST /api/fleet/jobs/activity, /heartbeat, GET /health         CF-45 (server/fleet/activity.ts)
//   GET|POST /api/fleet/jobs/watch                                  CF-46 (server/fleet/watch.ts)
//   GET|POST /api/fleet/jobs/do-not-collect                         the list every collector checks (server/fleet/do-not-collect.ts)
//   POST /api/fleet/jobs/erasures                                   the box's erase receipts (server/fleet/erase.ts)
//   GET /api/fleet/jobs/labels                                      CF-48 (server/fleet/admin/labels.ts labelledTrips)
//   POST /api/fleet/jobs/labels                                     N7: an agent's proposed labels (labels.ts importAgentLabels)
//   POST /api/fleet/jobs/labels/approve                             a second agent approves them (labels.ts approveAgentLabels)
//   GET /api/fleet/jobs/reviews/open                                the open agent-decidable reviews of a region (reviews.ts listAgentFleetReviews)
//   POST /api/fleet/jobs/reviews/decide                             a reviewer agent decides a registry review (reviews.ts decideAgentFleetReview)
//   /api/admin/fleet/reviews*, /api/admin/fleet/vessels*            CF-30, registered in routes/admin.ts (fleet/admin/*.ts)
//   /api/admin/fleet/operators*, /api/admin/fleet/outreach/:id      CF-32, registered in routes/admin.ts (fleet/admin/operators.ts)
//   GET /api/admin/fleet/coverage, GET /api/admin/fleet/ais/health   CF-35, registered in routes/admin.ts (fleet/admin/coverage.ts, ais-health.ts)
//   /api/admin/fleet/trips*, /api/admin/fleet/labels/:id/delete      CF-48, registered in routes/admin.ts (fleet/admin/labels.ts)
//   POST /api/admin/fleet/trips/:id/approve                          N7, registered in routes/admin.ts (fleet/admin/labels.ts)
//   GET /api/fleet/map/:layer  registered in adminRoutes (routes/admin.ts, CF-50, server/fleet/map.ts)
//   GET /api/fleet/public/heat  anonymous, registered in routes/public.ts ahead of this router with its own
//                               gate (FLEET_ENABLED and FLEET_PUBLIC_HEAT_ENABLED; N6, server/fleet/public-heat.ts)
import {Hono} from 'hono';
import type {MiddlewareHandler} from 'hono';
import {fleetSettings} from '../fleet/settings.ts';
import {registry, snapshot} from '../fleet/jobs.ts';
import {verifyJobToken} from '../job-auth.ts';
import type {JobClaims, JobScope} from '../job-auth.ts';
import {deployment} from '../config.ts';
import {json, budget, body} from '../http.ts';
import type {AppEnv} from '../env.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {fleetGo} from '../fleet/go.ts';
import {activity, health, heartbeat} from '../fleet/activity.ts';
import {watchList, watchUpdate} from '../fleet/watch.ts';
import {addForJobs, listForJobs} from '../fleet/do-not-collect.ts';
import {boxReceipts} from '../fleet/erase.ts';
import {labelledTrips, importAgentLabels, approveAgentLabels} from '../fleet/admin/labels.ts';   // CF-48, N7
import {decideAgentFleetReview, listAgentFleetReviews} from '../fleet/admin/reviews.ts';   // #3879
import {ClientError} from '../errors.ts';

const NOT_FOUND = (): Response => json({error: 'Not found'}, 404);

/** The fleet's hard switch as middleware (the shape of server/advisor/gate.ts). */
export const fleetGate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const settings = fleetSettings(c.env);
  if (!settings.enabled) return NOT_FOUND();
  if (c.var.path.startsWith('/api/fleet/map/') && !settings.mapEnabled) return NOT_FOUND();
  await next();
};

// The Hermes workflows (§ 12) call /api/fleet/jobs/* with a GitHub Actions OIDC
// token requested for the audience <public_origin>/api/fleet/jobs; each workflow
// must also be listed for its repository identity in deployments/production.json.
export const FLEET_JOB_SCOPE: JobScope = {
  audiencePath: '/api/fleet/jobs',
  workflows: ['fleet-health.yml'],
  fleetSchedulerWorkflows: ['fleet-registry.yml', 'fleet-osint.yml', 'fleet-ais.yml', 'fleet-ping.yml', 'fleet-label-approve.yml',
    'fleet-review-decide.yml'],
};
/** Test seam: the token check (default: verifyJobToken with FLEET_JOB_SCOPE). */
export const fleetJobs: {verify: (token: string | undefined) => Promise<JobClaims | false>} = {
  verify: token => verifyJobToken(token, deployment, FLEET_JOB_SCOPE),
};
const JOB_BUDGET = 240;   // requests a minute per run (jti), as the advisor-media job

/**
 * SCA-017: the only job routes ('METHOD /path') a FLEET_JOB_SCOPE workflow may
 * call when it is listed here. The hourly monitor (fleet-health.yml) reads the
 * health contract (staleness booleans and ages) and may run the identity ping
 * (no data); nothing else: no private dataset reads (snapshot, watch, labels)
 * and no mutations. The private ping workflow may only run the identity ping.
 */
export const FLEET_JOB_LIMITS: ReadonlyMap<string, readonly string[]> = new Map([
  ['Grahammmm/skippercast/.github/workflows/fleet-health.yml@refs/heads/main', ['GET /api/fleet/jobs/health', 'GET /api/fleet/jobs/ping']],
  ['Grahammmm/skippercast-ops/.github/workflows/fleet-ping.yml@refs/heads/main', ['GET /api/fleet/jobs/ping']],
  // The label-approval job: a separate workflow identity from the proposer's (fleet-ais.yml label import), run on
  // the second agent's reviewed set; it may approve agent labels and nothing else.
  ['Grahammmm/skippercast-ops/.github/workflows/fleet-label-approve.yml@refs/heads/main', ['POST /api/fleet/jobs/labels/approve']],
  // The review-decision job (G delegated registry reviews to agents, 2026-11-28): it records a reviewer agent's
  // decisions on registry reviews and nothing else; no other job identity may.
  ['Grahammmm/skippercast-ops/.github/workflows/fleet-review-decide.yml@refs/heads/main', ['POST /api/fleet/jobs/reviews/decide']],
]);
/** The one job identity allowed to approve agent labels (the private scheduler's label-approval workflow). */
export const LABEL_APPROVER_REF = 'Grahammmm/skippercast-ops/.github/workflows/fleet-label-approve.yml@refs/heads/main';
const LABEL_APPROVE_ROUTE = 'POST /api/fleet/jobs/labels/approve';
/** The one job identity allowed to record agent decisions on registry reviews. */
export const REVIEW_DECIDER_REF = 'Grahammmm/skippercast-ops/.github/workflows/fleet-review-decide.yml@refs/heads/main';
const REVIEW_DECIDE_ROUTE = 'POST /api/fleet/jobs/reviews/decide';
// Independent of the identity allowlist: adding a private workflow must not grant data access.
const privateScheduler = deployment.fleet_scheduler;
const privateDataWorkflows = new Set(privateScheduler ? ['fleet-registry.yml', 'fleet-osint.yml', 'fleet-ais.yml'].map(
  workflow => `${privateScheduler.repository}/.github/workflows/${workflow}@${privateScheduler.ref}`,
) : []);

/**
 * A fleet job identity, else 401; a route outside its FLEET_JOB_LIMITS, 403
 * before any storage work (the request budget included). Sets `fleetJob` to
 * the verified claims.
 */
export const requireFleetJob: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = c.req.header('Authorization')?.replace(/^Bearer /, '');
  const claims = await fleetJobs.verify(token);
  if (!claims) return json({error: 'Unauthorized'}, 401);
  const limit = FLEET_JOB_LIMITS.get(claims.workflow_ref);
  const route = `${c.req.method} ${c.req.path}`;
  const forbidden = limit ? !limit.includes(route)
    : (privateScheduler && claims.repository === privateScheduler.repository && !privateDataWorkflows.has(claims.workflow_ref))
      || route === LABEL_APPROVE_ROUTE || route === REVIEW_DECIDE_ROUTE;   // only their own jobs (limited above)
  if (forbidden) return json({error: 'Forbidden'}, 403);
  await budget(c.env, 'fleet-job:' + claims.jti, JOB_BUDGET);
  c.set('fleetJob', claims);
  await next();
};

const REGION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;   // a regions/<id> directory name

export const fleetRouter = new Hono<AppEnv>();
fleetRouter.use('/api/fleet/*', fleetGate);
fleetRouter.use('/api/admin/fleet/*', fleetGate);
fleetRouter.use('/api/fleet/jobs/*', requireFleetJob);

fleetRouter.get('/api/fleet/jobs/ping', c => {
  const region = c.req.query('region') ?? null;
  if (region !== null && !REGION.test(region)) return json({error: 'invalid region'}, 400);
  return json({ok: true, region});
});

fleetRouter.get('/go/:slug', fleetGate, rateLimit('PUBLIC_LIMITER', 'fleet-go'), c => fleetGo(c));
const UNAVAILABLE = (): Response => json({error: 'This service is temporarily unavailable.'}, 503);
fleetRouter.get('/api/fleet/jobs/snapshot', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await snapshot(c.env.DB, c.req.query('region'), c.req.query('cursor'));
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/registry', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await registry(c.env.DB, c.req.raw);
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/activity', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await activity(c.env.DB, c.req.raw);
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/heartbeat', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await heartbeat(c.env.DB, c.req.raw, c.env);
  return json(result.body, result.status);
});
fleetRouter.get('/api/fleet/jobs/health', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await health(c.env.DB, c.req.query('region'));
  return json(result.body, result.status);
});
fleetRouter.get('/api/fleet/jobs/watch', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await watchList(c.env.DB, c.req.query('region'), c.req.query('cursor'), c.req.query('status'));
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/watch', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await watchUpdate(c.env.DB, c.req.raw);
  return json(result.body, result.status);
});
fleetRouter.get('/api/fleet/jobs/do-not-collect', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await listForJobs(c.env.DB);
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/do-not-collect', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await addForJobs(c.env, c.req.raw);
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/erasures', async c => {
  if (!c.env.DB) return UNAVAILABLE();
  const result = await boxReceipts(c.env, c.req.raw, new Date().toISOString());
  return json(result.body, result.status);
});
fleetRouter.get('/api/fleet/jobs/labels', async c => {   // CF-48
  if (!c.env.DB) return UNAVAILABLE();
  const result = await labelledTrips(c.env.DB, c.req.query('region'), c.req.query('cursor'));
  return json(result.body, result.status);
});
const MAX_LABEL_BYTES = 256 * 1024;   // a trip's MAX_LABELS labels with their basis
fleetRouter.post('/api/fleet/jobs/labels', async c => {   // N7: one trip's agent labels, replacing that agent's
  if (!c.env.DB) return UNAVAILABLE();
  let input: Record<string, unknown>;
  try { input = await body(c.req.raw, MAX_LABEL_BYTES); }
  catch (error) {
    if (error instanceof ClientError && error.message === 'body too large') return json({error: 'body too large'}, 413);
    throw error;
  }
  const result = await importAgentLabels(c.env.DB, input, new Date().toISOString());
  return json(result.body, result.status);
});
fleetRouter.post('/api/fleet/jobs/labels/approve', async c => {   // a second agent approves one trip's agent labels
  // Only the label-approval job; the proposer's jobs (fleet-ais.yml and the other data workflows) never approve,
  // whatever names they send. Checked in requireFleetJob, before any storage work.
  if (!c.env.DB) return UNAVAILABLE();
  let input: Record<string, unknown>;
  try { input = await body(c.req.raw, MAX_LABEL_BYTES); }
  catch (error) {
    if (error instanceof ClientError && error.message === 'body too large') return json({error: 'body too large'}, 413);
    throw error;
  }
  const result = await approveAgentLabels(c.env.DB, input);
  return json(result.body, result.status);
});
fleetRouter.get('/api/fleet/jobs/reviews/open', async c => {   // #3879: the open agent-decidable reviews, for a proposer
  // The private registry data jobs only: the label-approval and review-decision jobs are limited to their own routes
  // (FLEET_JOB_LIMITS), so the job that records decisions never lists the queue.
  if (!c.env.DB) return UNAVAILABLE();
  const result = await listAgentFleetReviews(c.env.DB, c.req.query('region'), c.req.query('cursor'));
  return 'error' in result ? json({error: result.error}, 400) : json(result);
});
fleetRouter.post('/api/fleet/jobs/reviews/decide', async c => {   // a reviewer agent's decision on one registry review
  // Only the review-decision job (checked in requireFleetJob, before any storage work); the kinds it may decide
  // and the agent tag are decideAgentFleetReview's.
  if (!c.env.DB) return UNAVAILABLE();
  const outcome = await decideAgentFleetReview(c.env.DB, await body(c.req.raw, 8192), new Date().toISOString());
  switch (outcome.status) {
    case 'ok': return json(outcome.value);
    case 'not-found': return json({error: 'review not found'}, 404);
    case 'invalid': return json({error: outcome.error}, 400);
    case 'conflict': return json({error: outcome.error}, 409);
    case 'unavailable': return json({error: outcome.error}, 503);
  }
});
