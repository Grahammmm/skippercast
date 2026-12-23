// The small card of the offer in the alerts sheet (K-11). It is loaded only when the server says it shows (server/offer.ts offerCard), and its words with it.
// Both ways lead to the server's own page; no price is here.
import {language} from '../i18n.ts';

const COPY = {
  en: {text: 'You can have every trip watched against your limits.', see: 'See what you get', later: 'Not now'},
  es: {text: 'Podemos vigilar todos tus viajes según tus límites.', see: 'Mira qué recibes', later: 'Ahora no'},
};
export function OfferCard({trip}: {trip: string}) {
  const lang = language.value, copy = COPY[lang];
  return (
    <section class="app-terms" id="offer-card" aria-label={copy.text}>
      <p>{copy.text}</p>
      <div class="inavx-actions">
        <a class="ui-button" href={`/offer?${new URLSearchParams({trip, lang})}`}>{copy.see}</a>
        <form method="post" action={`/offer/not-now?lang=${lang}`}><input type="hidden" name="trip" value={trip} /><button type="submit" class="ui-button">{copy.later}</button></form>
      </div>
    </section>
  );
}
