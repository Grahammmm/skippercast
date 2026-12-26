import {seasonYear} from '../season.ts';
import {ruleProfile, type RulesRegion} from '../regs.ts';
import {language, t, type StringId} from '../i18n.ts';
import type {Profile} from '../profile.ts';
import './season.css';
export function SeasonStrip({data, species, region, year, profile}: {data: any; species: string; region: RulesRegion; year: number; profile?: Profile}) {
  const lang = language.value, season = seasonYear(data, species, region, year, lang, profile);
  if (!season) return null;
  const name = species === 'reef' ? t('season.species.reef', lang) : species === 'cabezon' || species === 'kelp-greenling' ? t(`season.species.${species}`, lang) : ruleProfile(data, species, region)?.name ?? species;
  return <section class="app-season" aria-label={t('season.aria', lang, {name, year})}>
    <h4>{t('season.heading', lang, {name, year})}</h4>
    <ol>{season.months.map(m => {
      const review = m.review ?? m.relatedReview;
      return <li key={m.month} data-state={m.state} data-review={review ? '' : undefined}>
        <span>{t(`season.month.${m.month}` as StringId, lang)}</span> <span>{m.label}</span>
        {review ? <p class="app-season-review">{m.relatedReview ? <><strong>{review.label}</strong>{' · '}</> : null}{review.reason}{' '}<a href={review.link} target="_blank" rel="noopener">{review.linkLabel}</a></p> : null}
      </li>;
    })}</ol>
    <p>{season.waiting ? t('season.waiting', lang) : season.revision ? t('season.footer', lang, {revision: season.revision}) : null}<a href={season.link.href} target="_blank" rel="noopener">{season.link.label}</a></p>
  </section>;
}
