// "Full for now" (K-11's words, K-12's address): the offer page and the way to payment both end here when every place is taken. How many there are is never said.
import type {Context} from 'hono';
import {html,pageLanguage} from '../advisor/pages/render.ts';
import {emailSender} from '../email.ts';
import {OFFER_COPY} from '../offer-copy.ts';
import {PLAN_COPY} from '../plan-copy.ts';
import {home,show} from './offer.ts';
import type {AppEnv} from '../env.ts';

/** All places are taken. Where there is a sender it takes an address too, by the rules of the other ports' news. */
export function fullPage(c:Context<AppEnv>,problem=''):Promise<Response>{
  const language=pageLanguage(new URL(c.req.url),c.req.header('Accept-Language')),copy=OFFER_COPY[language],{seat}=PLAN_COPY[language];
  const form=emailSender(c.env)?html`<p>${seat.lead}</p>${problem?html`<p role="alert" id="seat-problem"><strong>${problem}</strong></p>`:''}
<form method="post" action="/plan/seat?lang=${language}"><p><label for="seat-email">${seat.label}</label><br><input id="seat-email" name="email" type="email" autocomplete="email" maxlength="254" required ${problem?html`aria-describedby="seat-problem" aria-invalid="true"`:''}></p><p><button type="submit">${seat.send}</button></p></form>`:'';
  return show(c,copy.full,html`<p>${copy.fullText}</p>${form}${home(copy)}`,problem?400:200);
}
