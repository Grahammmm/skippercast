// What a saved trip carries, said in the alerts sheet before it is saved and beside it afterwards (K-11). The server decides it (server/cover.ts); these are
// only its words, in both languages. The words of the offer are not here: its small card loads its own (web/app/OfferCard.tsx).
//
// Erasable syntax only: Node tests import this file by type stripping.
import {lastDay} from './trip-form.ts';

export type TripCover = 'as before' | 'member' | 'exempt' | 'first free trip' | 'free' | 'unwatched' | 'numbers only';
/** GET /api/trips, only where the free limits count. */
export interface NextTrip {cover: TripCover; in_the_way: string[]; /** Of his cover, where it has an end. */ last_day?: string}
type Window = Parameters<typeof lastDay>[0];
/** The trip is not over on the last day of his cover: that ends at midnight. */
export const outlasts = (last: string | null | undefined, trip: Window): boolean => Boolean(last && trip.date) && lastDay(trip) > last!;

const en = {
  first: 'This is your free watched trip. We check it in full, against your limits. It counts as used once we start checking it.',
  free: 'This trip will carry official warnings, entrance restrictions and "could not check" only. We won\'t check your limits.',
  way: (trips: string[], day: string) => `A free account keeps one such trip at a time. You already have one on ${trips.join(' and one on ')}.${day ? ` This one is on ${day}.` : ''}`,
  replace: 'Replace it and save this trip',
  save: 'Save with warnings only',
  after: (day: string, paid: boolean) => `${paid ? 'Your cover runs' : 'Everything is free for you'} through ${day}. This trip ends after that: from then on it carries official warnings only, or nothing if another trip comes first.`,
  changed: 'Nothing was saved. What this trip would carry has changed. Read it above the button, then save again.',
  mark: {'first free trip': 'Your free watched trip.', free: "Official warnings only. We aren't checking your limits.", unwatched: "Not watched. Your cover has ended, and an earlier trip comes first."} as Partial<Record<TripCover, string>>,
  word: 'official warnings only',
  planned: 'This is your trip from the planner. Its stops and distances are saved with it.',
};
export type CoverCopy = typeof en;
const es: CoverCopy = {
  first: 'Este es tu viaje gratis con vigilancia completa. Comparamos el pronóstico con tus límites. Se da por usado con la primera revisión.',
  free: 'Para este viaje solo verás avisos oficiales, restricciones de la entrada y cuándo no pudimos comprobar algo. No revisaremos tus límites.',
  way: (trips, day) => `Con una cuenta gratuita puedes tener un solo viaje así a la vez. Ya tienes uno para el ${trips.join(' y otro para el ')}.${day ? ` Este es para el ${day}.` : ''}`,
  replace: 'Reemplazarlo y guardar este viaje',
  save: 'Guardar solo con avisos oficiales',
  after: (day, paid) => `${paid ? 'Tu cobertura dura' : 'Todo es gratis para ti'} hasta el ${day}, incluido. Este viaje termina después: desde entonces solo verás avisos oficiales, o nada si tienes otro viaje antes.`,
  changed: 'No se guardó nada. Cambió lo que recibirías para este viaje. Léelo encima del botón y guarda otra vez.',
  mark: {'first free trip': 'Tu viaje gratis con vigilancia completa.', free: 'Solo avisos oficiales. No estamos revisando tus límites.', unwatched: 'Sin vigilancia. Tu cobertura terminó y tienes otro viaje antes.'},
  word: 'solo avisos oficiales',
  planned: 'Este es tu viaje del planificador. Sus paradas y distancias se guardan con él.',
};
export const COVER_COPY: Record<'en' | 'es', CoverCopy> = {en, es};
/** What the form says above its button of this trip, or null: nothing is different for him. `day` writes a date in his language. */
export const carriedWords = (next: NextTrip, trip: Window, lang: 'en' | 'es', day: (date: string) => string): string | null =>
  next.cover === 'free' ? COVER_COPY[lang].free : next.cover === 'first free trip' ? COVER_COPY[lang].first : outlasts(next.last_day, trip) ? COVER_COPY[lang].after(day(next.last_day!), next.cover === 'member') : null;
/** Which of these words stood there, for the save: the server refuses it where they are no longer so. `all`: none did, also when the list could not be read, so nothing may end or be used up. */
export const toldOf = (next: NextTrip | null, trip: Window): {carries: 'warnings' | 'first' | 'ends' | 'all'; last_day?: string} =>
  next?.cover === 'free' ? {carries: 'warnings'} : next?.cover === 'first free trip' ? {carries: 'first'} : outlasts(next?.last_day, trip) ? {carries: 'ends', last_day: next!.last_day!} : {carries: 'all'};
