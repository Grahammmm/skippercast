// The Coast map's compact forecast summary and its disclosure control.
import type {Ref} from 'preact';
import {Verdict} from '../brief/Brief.tsx';
import {language, t} from '../i18n.ts';
import {Guard} from '../ui/Guard.tsx';

export const prototypeLayout: string = 'card';

export function PrototypeAnswer({now, onDetails, detailsOpen, panelId, detailsRef, primary = true}: {
  now: Date; onDetails: () => void; detailsOpen: boolean; panelId: string; detailsRef: Ref<HTMLButtonElement>; primary?: boolean;
}) {
  const lang = language.value;
  return (
    <section class="app-prototype-answer" aria-label={primary ? t('fa.aria', lang) : undefined}>
      <Guard name="verdict"><Verdict now={now} compact /></Guard>
      <div class="app-prototype-answer-actions">
        <p class="app-prototype-warning">{t('brief.skill.nav', lang)}</p>
        <button type="button" class="ui-button ui-button--quiet" ref={detailsRef} aria-expanded={detailsOpen}
          aria-controls={detailsOpen ? panelId : undefined} onClick={onDetails}>{t(detailsOpen ? 'shell.done' : 'brief.details', lang)}</button>
      </div>
    </section>
  );
}
