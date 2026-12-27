// An editable alert draft passed to the active account menu, never persisted. The brief starts one, and the planner where the form has to say something before the save (K-11).
import {effect, signal} from '@preact/signals';
import type {ComfortLimits} from './limits.ts';
import type {Profile} from './profile.ts';
import {profile, region} from './state.ts';

export type BriefAlertSeed = {
  region: string;
  profile: Profile;
  date: string;
  start: number;
  end: number;
  port: {lat: number; lon: number} | null;
  target: string;
  ownLimits: Pick<ComfortLimits, 'wind' | 'gust' | 'seas'> | null;
  /** The planner's own request (web/planner-alerts.ts): the form starts from it, and saves its stops and legs with the trip. */
  planned?: Record<string, unknown>;
};
type Request = BriefAlertSeed & {id: number; opener: HTMLButtonElement};
let sequence = 0;
const pending = signal<Request | null>(null);
export const briefAlertRequest: Readonly<typeof pending> = pending;

export function openBriefAlerts(seed: BriefAlertSeed, opener: HTMLButtonElement): void {
  if (seed.region === region.peek() && seed.profile === profile.peek()) pending.value = {...seed, id: ++sequence, opener};
}

/** A late close from another dialog cannot discard the current request. */
export function clearBriefAlerts(request = pending.peek()): boolean {
  if (!request || pending.peek() !== request) return false;
  pending.value = null;
  return true;
}

effect(() => {
  const request = pending.value;
  if (request && (request.region !== region.value || request.profile !== profile.value)) clearBriefAlerts(request);
});
