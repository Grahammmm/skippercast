// The terms a viewer ticks on the trip page before the page shows the result.
//
// THIS IS THE ONE PLACE THE FINAL TEXT GOES. What is here is a stand-in: no lawyer has cleared any wording. When the cleared
// text arrives, replace `notice` and `box` in both languages, set `standIn` to false and change `version`: a new version asks
// everyone to tick again. Until then nobody is asked, and nothing that rests on the terms is there (server/terms.ts, termsOn).
export const TRIP_TERMS = {
  version: 'stand-in-1',
  standIn: true,
  en: {
    notice: 'STAND-IN TEXT. The final terms will go here. No lawyer has cleared this wording.',
    box: 'I am 18 or over. I understand this is a planning aid. I accept the release of liability.',
  },
  es: {
    notice: 'TEXTO PROVISIONAL. Aquí irán los términos definitivos. Ningún abogado ha aprobado esta redacción.',
    box: 'Tengo 18 años o más. Entiendo que es una ayuda de planificación. Acepto la exención de responsabilidad.',
  },
} as const;
