// The saved-trip form: how they go comes first and decides what else is asked. The rules are web/trip-form.ts; this file only draws them.
// Limits start blank. No number is filled in, suggested or shown as an example, and nothing asks for a higher one.
import type {ComponentChildren, Ref, TargetedSubmitEvent} from 'preact';
import {Button} from '../ui/Button.tsx';
import {readableDate} from '../dates.ts';
import {localeOf, num, t, type Language, type StringId} from '../i18n.ts';
import {
  daySpans, DRAFT_FIELDS, isOvernight, LAUNCH_ELSEWHERE, LENGTH_RANGE, LIMIT_RANGE, morningDay, MORRO_BAY_LAUNCH, morningsMet, nextDay, PORT_SAN_LUIS_LAUNCH, questions,
  TRAVEL_MODES, typedLimit, usualMorningHour, waters, type DraftField, type DraftProblem, type FormRegion, type LimitKey, type MorningHighs, type TripDraft,
} from '../trip-form.ts';
// Made once a year from NDBC's yearly files by scripts/build_buoy_mornings.mjs.
import buoys from '../buoy-mornings.json';

const LIMITS: readonly {key: LimitKey; label: StringId; blank: StringId; step: string; met?: StringId; highs?: MorningHighs}[] = [
  {key: 'wind_limit', label: 'alerts.wind', blank: 'alerts.blank.wind', step: '1', met: 'alerts.met.wind', highs: buoys.wind},
  {key: 'gust_limit', label: 'alerts.gust', blank: 'alerts.blank.gust', step: '1', met: 'alerts.met.gust', highs: buoys.gust},
  {key: 'sea_limit', label: 'alerts.sea', blank: 'alerts.blank.sea', step: '0.5', met: 'alerts.met.sea', highs: buoys.sea},
  {key: 'chop_limit', label: 'alerts.chop', blank: 'alerts.blank.chop', step: '0.5'},
];
const monthName = (month: number, lang: Language) => new Intl.DateTimeFormat(localeOf(lang), {month: 'short', timeZone: 'UTC'}).format(Date.UTC(buoys.year, month - 1, 15));

/** Texts that take turns in one place. The ones that are off are hidden and keep their room, so what stands below never moves. */
const turns = (...texts: [on: boolean, text: ComponentChildren][]) => <div class="trip-turns">{texts.map(([on, text], i) => <div key={i} data-off={on ? undefined : ''}>{text}</div>)}</div>;

/** Last year's mornings at or under the limit that was typed, month by month. Drawn without counts until there is one: typing it moves nothing. */
function Mornings({limit, blank, title, highs, lang}: {limit: number | null; blank: ComponentChildren; title: StringId; highs: MorningHighs; lang: Language}) {
  const off = limit === null, months = morningsMet(highs, limit ?? 0), missing = months.filter(m => m.missing.length);
  const head = (n: number) => t(title, lang, {year: buoys.year, limit: num(n, lang)});
  return (
    <div class="trip-mornings">
      {turns([!!blank, blank], [!off, off ? null : head(limit)], [false, head(88.88)])/* the last is never seen: a wider number may not take one more line */}
      <ol aria-hidden={off ? 'true' : undefined}>{months.map(m => <li key={m.month}><span>{monthName(m.month, lang)}</span> {off ? '–' : m.counted ? t('alerts.met.month', lang, {met: m.met, counted: m.counted}) : t('alerts.met.none', lang)}</li>)}</ol>
      {missing.length ? <div data-off={off ? '' : undefined}>{t('alerts.met.missing', lang, {days: missing.map(m => `${monthName(m.month, lang)} ${daySpans(m.missing)}`).join('; ')})}</div> : null}
    </div>
  );
}

export type FoundProblem = DraftProblem & {fixed?: boolean};
export type TripFormProps = {
  region: FormRegion & {timezone: string}; lang: Language; draft: TripDraft; change: (field: DraftField, value: string) => void; onSubmit: (event: TargetedSubmitEvent<HTMLFormElement>) => void;
  range: {min: string; max: string}; species: {id: string; name: string; group: string}[]; /** The problem the last Save found; `fixed` once it is put right. */ problem: FoundProblem | null; disabled: boolean; form: Ref<HTMLFormElement>;
  /** What this trip will carry, said right above the button, and the button's own words when Save does more than save. */ before?: ComponentChildren; saveLabel?: string;
};

export function TripForm({region, lang, draft, change, onSubmit, range, species, problem, disabled, form, before, saveLabel}: TripFormProps) {
  const ask = questions(region, draft.travel_mode), hour = (field: DraftField) => /^\d{1,2}$/.test(draft[field].trim()) && Number(draft[field]) <= 23 ? Number(draft[field]) : null;
  const start = hour('start_hour'), end = hour('end_hour'), dated = draft.date >= range.min && draft.date <= range.max, day = (date: string) => readableDate(date, lang, region.timezone);
  const morning = start === null ? null : draft.morning_hour.trim() ? hour('morning_hour') : usualMorningHour(start), sent = start !== null && morning !== null ? morningDay(morning, start) : null;
  // Said by the page, tied to its field (WCAG 3.3.1), in the page's language; hence noValidate.
  const wrong = problem && !problem.fixed ? problem.field : null;
  const field = (name: DraftField, note?: string) => ({name, value: draft[name], ...(wrong === name ? {'aria-invalid': 'true' as const, 'aria-describedby': 'trip-problem'} : note ? {'aria-describedby': note} : {})});
  /** Under a field: its note or, in the same place, what Save found wrong with it. */
  const under = (name: DraftField, id = '', text: ComponentChildren = null) => problem?.field === name || text ? <div class="small trip-note">
    {turns([wrong !== name, text && <div id={id}>{text}</div>], [wrong === name, problem?.field === name && <p id="trip-problem" role="alert">{t(problem.id, lang)}</p>])}</div> : null;
  const hours = {type: 'number', inputMode: 'numeric', min: '0', max: '23', step: '1'} as const;
  const blankAll = (['wind_limit', 'gust_limit', 'sea_limit'] as const).every(key => !draft[key].trim());
  return (
    <form id="save-alert" ref={form} class="insight-form" noValidate onSubmit={onSubmit} onInput={e => {
      const {name, value} = e.target as HTMLInputElement | HTMLSelectElement;
      if ((DRAFT_FIELDS as readonly string[]).includes(name)) change(name as DraftField, value);
    }}>
      <fieldset class="trip-question" {...(wrong === 'travel_mode' ? {'aria-describedby': 'trip-problem'} : {})}>
        <legend>{t('alerts.mode', lang)}</legend>
        {TRAVEL_MODES.map(mode => <label key={mode} class="trip-choice"><input type="radio" name="travel_mode" value={mode} checked={draft.travel_mode === mode} />{t(`alerts.mode.${mode}`, lang)}</label>)}
        {under('travel_mode')}
      </fieldset>
      {draft.travel_mode ? <>
        {ask.limits ? null : <p class="small trip-wide">{t('alerts.mode.numbers', lang)}</p>}
        {ask.launch ? <div><label>{t('alerts.launch', lang)}<select {...field('launch_point')}><option value="">{t('alerts.choose', lang)}</option>
          <option value={MORRO_BAY_LAUNCH}>{t('alerts.launch.morro', lang)}</option><option value={PORT_SAN_LUIS_LAUNCH}>{t('alerts.launch.luis', lang)}</option></select></label>{under('launch_point')}</div> : null}
        {ask.entrance ? <div><label>{t('alerts.entrance', lang)}<select {...field('launch_point', 'trip-entrance-note')}><option value="">{t('alerts.choose', lang)}</option>
          <option value={MORRO_BAY_LAUNCH}>{t('alerts.entrance.yes', lang)}</option><option value={LAUNCH_ELSEWHERE}>{t('alerts.entrance.no', lang)}</option></select></label>
          {under('launch_point', 'trip-entrance-note', draft.launch_point ? null : t('alerts.entrance.blank', lang))}</div> : null}
        <div><label>{t('alerts.area', lang)}<select {...field('point')}><option value="">{t('alerts.choose', lang)}</option>{waters(region).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>{under('point')}</div>
        <div><label>{t('alerts.date', lang)}<input {...field('date')} type="date" min={range.min} max={range.max} /></label>{under('date')}</div>
        <div><label>{t('alerts.from', lang)}<input {...field('start_hour')} {...hours} /></label>{under('start_hour')}</div>
        <div><label>{t('alerts.until', lang)}<input {...field('end_hour', 'trip-return-note')} {...hours} /></label>
          {under('end_hour', 'trip-return-note', dated && start !== null && end !== null && isOvernight({travel_mode: draft.travel_mode, start_hour: start, end_hour: end}) ? t('alerts.nextDay', lang, {date: day(nextDay(draft.date))}) : null)}</div>
        <div><label>{t('alerts.species', lang)}<select id="species-select" {...field('species')}>
          {[...new Set(species.map(o => o.group))].map(group => <optgroup key={group} label={group}>{species.filter(o => o.group === group).map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</optgroup>)}
        </select></label>{under('species')}</div>
        {ask.length ? <div><label>{t('alerts.length', lang)}<input {...field('boat_length_ft', 'trip-length-note')} type="number" inputMode="decimal" min={LENGTH_RANGE[0]} max={LENGTH_RANGE[1]} step="any" /></label>
          {under('boat_length_ft', 'trip-length-note', draft.launch_point === MORRO_BAY_LAUNCH ? t('alerts.length.why', lang) : null)}</div> : null}
        {ask.morning ? <div><label>{t('alerts.morning', lang)}<input {...field('morning_hour', 'trip-morning-note')} value={draft.morning_hour || (start === null ? '' : String(usualMorningHour(start)))} {...hours} /></label>
          {under('morning_hour', 'trip-morning-note', dated && sent ? t('alerts.morning.at', lang, {hour: morning!, date: day(sent === 'launch day' ? draft.date : nextDay(draft.date, -1))}) : null)}</div> : null}
        {ask.limits ? <fieldset class="trip-question">
          <legend>{t('alerts.limits.ask', lang)}</legend>
          {LIMITS.map(({key, label, blank, step, met, highs}) => {
            const limit = typedLimit(draft, key), id = `trip-${key}-note`, empty = !draft[key].trim(), home = region.id === buoys.region;
            return <div key={key}><label>{t(label, lang)}<input {...field(key, id)} type="number" inputMode="decimal" min={LIMIT_RANGE[key][0]} max={LIMIT_RANGE[key][1]} step={step} autocomplete="off" /></label>
              {under(key, id, met && highs && home ? <Mornings limit={limit} blank={empty && t(blank, lang)} title={met} highs={highs} lang={lang} />
                : turns([empty, t(blank, lang)], [!empty && home, home && t('alerts.met.chop', lang)]))}</div>;
          })}
          {region.id === buoys.region ? <p class="small">{t('alerts.met.source', lang)}</p> : null}
          {blankAll ? <p id="trip-numbers-only"><strong>{t('alerts.blank.all', lang)}</strong></p> : null}
        </fieldset> : null}
      </> : null}
      {before}
      <Button type="submit" variant="primary" disabled={disabled}>{saveLabel ?? t('alerts.save', lang)}</Button>
    </form>
  );
}
