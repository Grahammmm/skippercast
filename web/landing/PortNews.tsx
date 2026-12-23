// "Tell me when this covers [port]" (K-11), for a port whose region is not active yet: an email address, never a trip. It loads only where email sign-in is on
// and the free limits count (GET /api/session `email_link` and `watch_by`), with its own words.
import {useState} from 'preact/hooks';
import type {TargetedSubmitEvent} from 'preact';
import {Button} from '../ui/Button.tsx';

export const NEWS_FORM = {
  en: {title: (port: string) => `Tell me when this covers ${port}`, intro: 'Trip alerts are not here yet. Leave an email address, and we write to you once they are.', email: 'Email address', button: 'Tell me',
    sent: 'Check your mail, and tap the button behind the link. Until then you are not on the list.', failed: "That didn't work. Check the address, or try again in a few minutes."},
  es: {title: (port: string) => `Avísame cuando esto cubra ${port}`, intro: 'Las alertas de viaje aún no llegan aquí. Deja un correo y te escribimos cuando lleguen.', email: 'Correo electrónico', button: 'Avísame',
    sent: 'Revisa tu correo, abre el enlace y toca el botón. Hasta entonces no estás en la lista.', failed: 'No funcionó. Revisa la dirección o inténtalo de nuevo en unos minutos.'},
} as const;

export function PortNews({port, lang}: {port: {id: string; name: string}; lang: 'en' | 'es'}) {
  const copy = NEWS_FORM[lang], [state, setState] = useState<'open' | 'busy' | 'sent' | 'failed'>('open');
  const ask = async (event: TargetedSubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (state === 'busy') return;
    const email = String(new FormData(event.currentTarget).get('email'));
    setState('busy');
    const ok = await fetch('/api/port-news', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email, port: port.id, lang})}).then(r => r.status === 202, () => false);
    setState(ok ? 'sent' : 'failed');
  };
  return (
    <section class="landing-watch landing-news" aria-labelledby="landing-news-title">
      <h2 id="landing-news-title">{copy.title(port.name)}</h2>
      {state === 'sent' ? null : <><p>{copy.intro}</p>
        <form onSubmit={e => void ask(e)}>
          <label class="landing-watch-wide">{copy.email}<input type="email" name="email" autocomplete="email" maxLength={254} required /></label>
          <Button type="submit">{copy.button}</Button>
        </form></>}
      <p role="status" class="landing-watch-note">{state === 'sent' ? copy.sent : state === 'failed' ? copy.failed : ''}</p>
    </section>
  );
}
