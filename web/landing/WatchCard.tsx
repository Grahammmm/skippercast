// The home page's way into a watched trip (K-11): port, day, hours and how he goes, carried into the saved-trip form. It loads only where the free limits
// count, with its own words. The button names the way a message really goes out: GET /api/session says which (`watch_by`).
import {useState} from 'preact/hooks';
import type {TargetedSubmitEvent} from 'preact';
import {alertDate, dateRange} from '../alerts.ts';
import type {Port} from '../ports.ts';
import {TRAVEL_MODES, type TravelMode} from '../trip-form.ts';
import {Button} from '../ui/Button.tsx';
import {goodDraft, keepWatch, keptWatch, watchPorts, watchURL} from '../watch-draft.ts';
import {sayWay} from '../visit.ts';
import {DEFAULT_ZONE} from '../zone.ts';

export type WatchBy = 'text' | 'email' | 'push';
export const WATCH_COPY = {
  en: {title: 'Going out?', intro: 'Tell us the trip. If the forecast or an official warning changes, we send you a message.', port: 'Port', day: 'Day', from: 'From', to: 'Back by', how: 'How are you going?',
    modes: {boat: 'My own boat', kayak: 'Kayak', shore: 'From shore', dive: 'Dive or spear', charter: 'Riding on a charter'},
    button: {text: 'Text me if this changes', email: 'Email me if this changes', push: 'Notify my phone if this changes'},
    next: 'Next you sign in, and see what the trip will carry before you save it.', wrong: 'Choose a day in the next 90 days, and two different hours.'},
  es: {title: '¿Vas a salir?', intro: 'Dinos tu viaje. Si cambia el pronóstico o un aviso oficial, te enviamos un mensaje.', port: 'Puerto', day: 'Día', from: 'Desde', to: 'Regreso', how: '¿Cómo vas a ir?',
    modes: {boat: 'En mi propia embarcación', kayak: 'En kayak', shore: 'Desde la orilla', dive: 'Buceo o pesca submarina', charter: 'De pasajero en un barco chárter'},
    button: {text: 'Avísame por mensaje de texto si esto cambia', email: 'Avísame por correo si esto cambia', push: 'Avísame en mi teléfono si esto cambia'},
    next: 'Después inicias sesión y ves qué avisos tendrás para el viaje antes de guardarlo.', wrong: 'Elige un día de los próximos 90 y dos horas distintas.'},
} as const;

export function WatchCard({ports, by, lang, navigate}: {ports: readonly Port[]; by: WatchBy; lang: 'en' | 'es'; navigate: (url: string) => void}) {
  const copy = WATCH_COPY[lang], list = watchPorts(ports), [kept] = useState(() => keptWatch()), [wrong, setWrong] = useState(false), range = dateRange(DEFAULT_ZONE);
  if (!list.length) return null;
  const hours = Array.from({length: 24}, (_, h) => <option key={h} value={h}>{h}:00</option>);
  const go = (event: TargetedSubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget), port = list.find(one => one.id === form.get('port'));
    const draft = {region: port?.region ?? '', port: port?.id ?? '', point: port?.forecast_point ?? '', date: String(form.get('date')), start: Number(form.get('start')), end: Number(form.get('end')), how: String(form.get('how')) as TravelMode};
    if (!goodDraft(draft)) { setWrong(true); return; }
    keepWatch(draft);
    sayWay(draft.how);
    navigate(watchURL(draft));
  };
  return (
    <section class="landing-watch" aria-labelledby="landing-watch-title">
      <h2 id="landing-watch-title">{copy.title}</h2>
      <p>{copy.intro}</p>
      <form onSubmit={go}>
        <label class="landing-watch-wide">{copy.port}<select name="port" defaultValue={kept?.port}>{list.map(port => <option key={port.id} value={port.id} selected={port.id === kept?.port}>{port.name}</option>)}</select></label>
        <label>{copy.day}<input type="date" name="date" min={range.min} max={range.max} defaultValue={kept?.date ?? alertDate(DEFAULT_ZONE)} required /></label>
        <label>{copy.from}<select name="start" defaultValue={String(kept?.start ?? 7)}>{hours}</select></label>
        <label>{copy.to}<select name="end" defaultValue={String(kept?.end ?? 13)}>{hours}</select></label>
        <label class="landing-watch-wide">{copy.how}<select name="how" required defaultValue={kept?.how ?? ''}><option value="" />{TRAVEL_MODES.map(mode => <option key={mode} value={mode}>{copy.modes[mode]}</option>)}</select></label>
        <Button type="submit" variant="primary">{copy.button[by]}</Button>
      </form>
      <p role="status" class="landing-watch-note">{wrong ? copy.wrong : copy.next}</p>
    </section>
  );
}
