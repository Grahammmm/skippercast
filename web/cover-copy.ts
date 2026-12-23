// What a saved trip carries, said in the alerts sheet before it is saved and beside it afterwards (K-11). The server decides it (server/cover.ts); these are
// only its words, in both languages. The words of the offer are not here: its small card loads its own (web/app/OfferCard.tsx).
//
// Erasable syntax only: Node tests import this file by type stripping.
export type TripCover = 'as before' | 'member' | 'exempt' | 'first free trip' | 'free' | 'unwatched' | 'numbers only';
/** GET /api/trips, only where the free limits count. */
export interface NextTrip {cover: TripCover; in_the_way: string[]; last_day?: string}

const en = {
  first: 'This is your free watched trip. We check it in full, against your limits. It counts as used once we start checking it.',
  free: 'This trip will carry official warnings, entrance restrictions and "could not check" only. We won\'t check your limits.',
  way: (trips: string) => `A free account keeps one such trip at a time. In the way: ${trips}.`,
  replace: 'Replace it and save this trip',
  save: 'Save with warnings only',
  after: (day: string) => `Everything is free for you through ${day}. This trip is after that: it will then carry official warnings only, or nothing if another trip comes first.`,
  changed: 'Nothing was saved. What this trip would carry has changed. Read it above the button, then save again.',
  mark: {'first free trip': 'Your free watched trip.', free: "Official warnings only. We aren't checking your limits.", unwatched: "Not watched. Your cover has ended, and an earlier trip comes first."} as Partial<Record<TripCover, string>>,
  word: 'official warnings only',
};
export type CoverCopy = typeof en;
const es: CoverCopy = {
  first: 'Este es tu viaje vigilado gratis. Lo revisamos completo, según tus límites. Cuenta como usado cuando empezamos a revisarlo.',
  free: 'Este viaje solo llevará avisos oficiales, restricciones de la entrada y "no se pudo comprobar". No revisaremos tus límites.',
  way: trips => `Una cuenta gratuita guarda un solo viaje así a la vez. Ya tienes: ${trips}.`,
  replace: 'Reemplazarlo y guardar este viaje',
  save: 'Guardar solo con avisos oficiales',
  after: day => `Todo es gratis para ti hasta el ${day}. Este viaje es después: entonces llevará solo avisos oficiales, o nada si otro viaje va antes.`,
  changed: 'No se guardó nada. Lo que llevaría este viaje ha cambiado. Léelo encima del botón y guarda otra vez.',
  mark: {'first free trip': 'Tu viaje vigilado gratis.', free: 'Solo avisos oficiales. No estamos revisando tus límites.', unwatched: 'Sin vigilancia. Tu cobertura terminó y otro viaje va antes.'},
  word: 'solo avisos oficiales',
};
export const COVER_COPY: Record<'en' | 'es', CoverCopy> = {en, es};
/** What the form says above its button of a trip on `date`, or null: nothing is different for him. `day` writes a date in his language. */
export const carriedWords = (next: NextTrip, date: string, lang: 'en' | 'es', day: (date: string) => string): string | null =>
  next.cover === 'free' ? COVER_COPY[lang].free : next.cover === 'first free trip' ? COVER_COPY[lang].first : next.last_day && date > next.last_day ? COVER_COPY[lang].after(day(next.last_day)) : null;
