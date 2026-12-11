import type {Profile} from '../profile.ts';

/** The four ways a person fishes on the How card. Pier has no reading of its own yet: it uses the shore one. */
export const HOW = [
  {id: 'shore', word: 'Shore', line: 'Beach or rocks, on foot'},
  {id: 'pier', word: 'Pier', line: 'Pier or jetty'},
  {id: 'kayak', word: 'Kayak', line: 'Paddle or pedal'},
  {id: 'boat', word: 'Boat', line: 'Any powered boat'},
] as const;
export type How = typeof HOW[number]['id'];

/** The app profile a How choice reads with. */
export const profileFor = (how: How): Profile => how === 'pier' ? 'shore' : how;

/** Both the home screen and the port planner read this choice on this device. */
export const HOW_KEY = 'skippercast-next-how-v1';
export const isHow = (value: unknown): value is How => HOW.some(h => h.id === value);
