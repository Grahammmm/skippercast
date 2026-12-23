// /record: the last 30 evening calls beside what the buoys read, and how often a call was wrong. Every number comes from
// summary.json, which scripts/public_record.mjs makes from the archive. No price, no offer, no word about a boat being fit to go.
import {escape as esc} from '../packages/coast/src/information.ts';
import {publicPageTags} from '../packages/coast/src/public-page.ts';
import {ndbcStationURL} from '../web/station-label.ts';
import {ENOUGH_MORNINGS, type Key, type Morning, type Summary} from './public-record.ts';

export const RECORD = '/record';
const TITLE = 'How often our evening call was wrong', DESCRIPTION = 'Each evening we write down what the forecast means for four invented boats the next morning. The next afternoon we check it against two NOAA buoys.';
const ARCHIVE = 'https://github.com/Grahammmm/skippercast/commits/public-record', METHOD = 'https://github.com/Grahammmm/skippercast/blob/main/docs/public-record.md';
const PT = 'America/Los_Angeles', KEYS: readonly Key[] = ['wind', 'gust', 'sea'];
const NAME = {wind: 'wind', gust: 'gusts', sea: 'seas'} as const, UNIT = {wind: 'kt', gust: 'kt', sea: 'ft'} as const;

const day = (date: string, options: Intl.DateTimeFormatOptions = {weekday: 'short', month: 'short', day: 'numeric'}) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', ...options}).format(new Date(date + 'T12:00:00Z'));
const hour = (at: string) => new Intl.DateTimeFormat('en-US', {timeZone: PT, hour: 'numeric'}).format(new Date(at)).replace(/\s/, ' ').toLowerCase();
const minute = (at: string) => new Intl.DateTimeFormat('en-US', {timeZone: PT, hour: 'numeric', minute: '2-digit'}).format(new Date(at)).replace(/\s/, ' ').toLowerCase();
const amount = (key: Key, value: number) => `${NAME[key]} ${value.toFixed(1)} ${UNIT[key]}`;
const many = (n: number, one: string, more = one + 's') => `${n} ${n === 1 ? one : more}`;
const list = (words: string[]) => new Intl.ListFormat('en-US').format(words);

type Boat = Morning['boats'][number];
/** The call in the words of the evening message. */
export function saidWords({said, near, passing}: Pick<Boat, 'said' | 'near' | 'passing'>): string {
  if (said === 'no call: advisory' || said === 'could not check') return said[0]!.toUpperCase() + said.slice(1);
  if (said === 'within') return 'Within all trip';
  if (said === 'above') return 'Above' + (passing ? ` from ${hour(passing)}` : '');
  return `${said === 'within-until' ? 'Within until' : 'Close from'} ${hour(near!)}${passing === null ? '' : passing === near ? ', then above' : `, above from ${hour(passing)}`}`;
}
function outcomeWords(boat: Boat): string {
  // A wrong "within" gives the reading. For the rest the highest readings stand in the line of the date.
  const wrongly = boat.outcome === 'wrong', over = boat.over.length ? wrongly ? list(boat.over.map(o => `${amount(o.what, o.value)} at ${minute(o.at)}`)) : `${list(boat.over.map(o => NAME[o.what]))} went over` : 'stayed inside';
  if (boat.outcome === 'not scored') return 'Not scored';
  return boat.outcome === 'not counted' ? `Not counted: ${over}` : `<strong>${wrongly ? 'Wrong' : 'Right'}</strong>: ${over}`;
}
/** Why a morning has no score, or nothing. */
function note(m: Morning): string {
  if (m.state === 'late') return 'No call: late. We can’t show that one was saved before 6 am, so there is nothing to score.';
  if (m.state === 'advisory') return `No call: advisory. The National Weather Service had posted ${esc(list(m.advisories))}. Not scored.`;
  if (m.state === 'advised') return `An advisory came after our call. The National Weather Service posted ${esc(list(m.advisories))}. Not scored.`;
  if (m.state === 'unread') return 'Could not check. The weather alerts for this morning could not be read again afterwards. Not scored.';
  if (m.state === 'unchecked') return 'Could not check. A forecast or the weather alerts could not be read that evening. Not scored.';
  if (m.state === 'missing' && m.why) return 'Buoy readings missing. We read the buoys too late, and NOAA’s file no longer went back to this morning. Not scored.';
  if (m.state === 'missing') return `Buoy readings missing: ${list(KEYS.filter(k => m.missing_minutes![k] > 0).map(k => `${Math.round(m.missing_minutes![k])} minutes of ${NAME[k]}`))}. Not scored.`;
  return m.state === 'waiting' ? 'Not checked yet. The buoy readings or the weather alerts for this morning are not in.' : '';
}
function morningRows(m: Morning): string {
  const top = m.highest ? KEYS.filter(k => m.highest![k] !== null).map(k => amount(k, m.highest![k]!)) : [], why = note(m), called = m.boats.length > 0 && m.state !== 'advisory' && m.state !== 'unchecked';
  const head = `<tr><th scope="rowgroup" colspan="3" style="padding-top:var(--space-5)">${day(m.date)}${top.length ? `<br><span class="small">Buoys’ highest: ${top.join(', ')}</span>` : ''}${why ? `<br><span class="small">${why}</span>` : ''}</th></tr>`;
  return `<tbody data-state="${m.state}">${head}${called ? m.boats.map(b => `<tr><td>${b.wind}/${b.gust}/${b.sea}</td><td>${saidWords(b)}</td><td>${m.state === 'waiting' ? 'Waiting' : outcomeWords(b)}</td></tr>`).join('') : ''}</tbody>`;
}
/** What the mornings an advisory left out would have added. Those with too many readings missing are named, not counted as right. */
function advisedWords({days: {advised}, advised: {judged, wrong}}: Summary): string {
  const few = advised - judged, tooLittle = 'the buoys sent too little to tell';
  if (!judged) return few ? ` On the ${few === 1 ? 'morning' : `${few} mornings`} when an advisory came after our call, ${tooLittle} if a call of ours would have been wrong.` : '';
  return ` Had we scored the mornings when an advisory came after our call, at least one of our calls would have been wrong on ${wrong} of ${judged}.${few ? ` On ${few} more ${tooLittle}.` : ''}`;
}

/** A number stays on one line with its unit. */
export const recordContent = (s: Summary): string => content(s).replace(/(\d) (am|pm|kt|ft)\b/g, '$1\u00a0$2');
function content(s: Summary): string {
  const enough = s.days.scored >= ENOUGH_MORNINGS, since = day(s.from, {month: 'long', day: 'numeric', year: 'numeric'});
  const rate = (wrong: number, calls: number) => calls ? `${wrong} of ${calls}${enough ? ` (${(100 * wrong / calls).toFixed(1)}%)` : ''}` : enough ? 'No such call yet' : 'Not scored yet';
  const rows: [string, string][] = [...KEYS.map((k): [string, string] => [`“Within” was wrong for ${NAME[k]}`, rate(s.within.wrong[k], s.within.calls)]), ['“Above” was wrong', rate(s.above.wrong, s.above.calls)]];
  const out = ([['advisory', 'with an advisory'], ['advised', 'with an advisory that came after our call'], ['unchecked', 'we could not check'], ['unread', 'with alerts we could not read again'], ['late', 'written too late'], ['missing', 'with buoy readings missing']] as const).filter(([state]) => s.days[state]).map(([state, words]) => `${s.days[state]} ${words}`);
  const buoy = (id: string, name: string) => `<a href="${esc(ndbcStationURL(id)!)}" rel="noopener">${name} buoy (${id})</a>`;
  return `<h1>${TITLE}</h1>
<p>The four boats on this page are invented. Each evening at 6 pm we write down what the forecast means for them the next morning, 6 am to 1 pm. The next afternoon we check it against two NOAA buoys. A call is saved before its morning starts and is never changed. It shows here once that morning is over. “Within” means inside that boat’s limits, “close” means near one of them, and “above” means over one.</p>
<h2>The count so far</h2>
<p>${s.days.scored ? `${many(s.days.scored, 'morning')} scored since ${since}, four boats each.` : `No morning is scored yet. The record starts on ${since}.`}${enough ? '' : ` We give percentages once there are ${ENOUGH_MORNINGS}.`}</p>
<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="How often a call was wrong"><table><thead><tr><th scope="col">Call</th><th scope="col">Times wrong</th></tr></thead><tbody>${rows.map(([what, n]) => `<tr><th scope="row">${what}</th><td>${n}</td></tr>`).join('')}</tbody></table></div>
<p>“Close” is shown below and not counted${s.close.calls ? `: ${many(s.close.calls, 'call')} so far` : ''}.${out.length ? ` Mornings not scored: ${list(out)}.` : ''}${advisedWords(s)}</p>
<h2>${s.mornings.length > 1 ? `The last ${s.mornings.length} mornings` : 'Morning by morning'}</h2>
${s.mornings.length ? `<p>10/15/5 means an invented boat with limits of 10 knots of wind, 15 knots of gusts and 5 feet of seas.</p>
<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="Each morning’s calls and buoy readings"><table><thead><tr><th scope="col">Limits</th><th scope="col">We said</th><th scope="col">The buoys</th></tr></thead>${s.mornings.map(morningRows).join('')}</table></div>` : '<p>The first morning will show here.</p>'}
<h2>How we score</h2>
<ul><li><strong>Within</strong> is wrong if a buoy read more than 2 knots or 1 foot over the limit, from 6 am to the hour we named, or to 1 pm if we named none.</li>
<li><strong>Above</strong> is wrong if every reading from 6 am to 1 pm stayed inside all three limits. “Close, then above” is scored as an “above”.</li>
<li>Every single reading counts. We don’t use hourly averages.</li>
<li>If more than an hour of readings is missing at either buoy, the morning isn’t scored.</li>
<li>If the National Weather Service has an advisory, watch or warning out for those hours, we make no call. If one comes after our call, the morning is listed with what we said and isn’t scored.</li></ul>
<h2>Where the numbers come from</h2>
<p>Both the forecast and the result are read at the buoys, not at anyone’s launch. Your water can differ. Wind and gusts are for the ${buoy('46011', 'Santa Maria')}. Seas are for the ${buoy('46215', 'Diablo Canyon')} and the forecast grid cells beside it. Each hour takes the higher of the NOAA and ECMWF forecasts.</p>
<p>The Santa Maria buoy measures wind about 4 metres above the water and forecasts are for 10 metres, so we multiply its wind and gusts by 1.093. NOAA sometimes corrects readings later. We keep the ones we read that afternoon, with the time.</p>
<p>Forecasts: NOAA GFS and GFS-Wave, and ECMWF IFS and WAM. Buoys: <a href="https://www.ndbc.noaa.gov/" rel="noopener">NOAA National Data Buoy Center</a>. Alerts: <a href="https://www.weather.gov/marine/" rel="noopener">National Weather Service</a>.</p>
<p class="small">ECMWF data: Copyright © ${s.from.slice(0, 4)}${s.made_at.slice(0, 4) > s.from.slice(0, 4) ? `–${s.made_at.slice(0, 4)}` : ''} European Centre for Medium-Range Weather Forecasts (ECMWF). Source: <a href="https://www.ecmwf.int" rel="noopener">www.ecmwf.int</a>. Published under <a href="https://creativecommons.org/licenses/by/4.0/" rel="noopener">Creative Commons Attribution 4.0 International</a>. Changed here: read at one point, converted to knots and feet, and put on the hour. ECMWF does not accept any liability for errors or omissions in the data, their availability, or any loss or damage arising from their use.</p>
<p>Check it yourself: <a href="${ARCHIVE}" rel="noopener">every saved call and reading, with the time it was saved</a>, and <a href="${METHOD}" rel="noopener">the rules in full</a>.</p>
<p class="small">This is a record of past forecasts. Not for navigation. Read the National Weather Service marine forecast before any trip.</p>`;
}

/** The page in the readable shell, which keeps it out of search; null when the shell lost its slot. */
export function recordHtml(summary: Summary, template: string, origin: string): string | null {
  if (template.split('<!--COAST_REPORT-->').length !== 2) return null;
  const url = origin + RECORD, title = `${TITLE} · SkipperCast`;
  return template.replace(/<title>[^<]*<\/title>/, () => `<title>${esc(title)}</title><meta name="description" content="${esc(DESCRIPTION)}"><link rel="canonical" href="${esc(url)}">${publicPageTags(url, title, TITLE, DESCRIPTION)}`)
    .replace('<!--COAST_REPORT-->', () => recordContent(summary));
}
