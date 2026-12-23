// The pages behind an email link, as HTML without JavaScript, in the look of the trip page. A link that is late, used, made up or can't be
// used for this account gives the same page, byte for byte.
import {html,raw} from './advisor/pages/render.ts';
import type {Html} from './advisor/pages/render.ts';
import {LINK_COPY} from '../web/email-link-copy.ts';

export interface SignInView {language:'en'|'es';/** Stylesheet and icon tags. */ head:string}
/** `address` is masked. */
export type SignInPage={kind:'sign-in'|'add';token:string;address:string}|{kind:'elsewhere'|'dead'|'done'|'added'|'no-cookie'|'refused'|'failed'};

function content(page:SignInPage,language:'en'|'es'):{title:string;body:Html}{
  const copy=LINK_COPY[language],query=language==='es'?'?lang=es':'';
  const home=html`<p><a class="button" href="/">${copy.home}</a></p>`,again=html`<p><a class="button" href="/#account">${copy.dead.again}</a></p>`;
  switch(page.kind){
    case 'sign-in': case 'add':{
      const own=page.kind==='add'?copy.add:copy.signIn;
      return {title:own.title,body:html`<p>${own.text(page.address)}</p>
<form method="post" action="/sign-in/${page.token}${query}"><button type="submit">${own.button}</button></form>
${page.kind==='sign-in'?html`<p>${copy.signIn.browser}</p>
`:''}<p class="small">${copy.signIn.ask}</p>`};
    }
    case 'elsewhere': return {title:copy.elsewhere.title,body:html`<p>${copy.elsewhere.text}</p>`};
    case 'dead': return {title:copy.dead.title,body:html`<p>${copy.dead.text}</p>${again}<p class="small">${copy.dead.keeps}</p>`};
    case 'done': return {title:copy.done.title,body:html`<p>${copy.done.text}</p>${home}<p class="small">${copy.done.inApp}</p>`};
    case 'added': return {title:copy.added.title,body:html`<p>${copy.added.text}</p>${home}`};
    case 'no-cookie': return {title:copy.noCookie.title,body:html`<p>${copy.noCookie.text}</p>${again}`};
    default: return {title:copy[page.kind].title,body:html`<p>${copy[page.kind].text}</p>`};
  }
}

export function signInPage(page:SignInPage,{language,head}:SignInView):string{
  const copy=LINK_COPY[language],{title,body}=content(page,language);
  return html`<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${title} · SkipperCast</title>
${raw(head)}
</head>
<body class="coast-readable trip-page">
<a class="skip-link" href="#main">${copy.skip}</a>
<header><a class="brand" href="/">SkipperCast</a></header>
<main id="main">
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`.value;
}
