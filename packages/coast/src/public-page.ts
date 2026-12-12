import {escape} from './information.ts';

/** Both the Worker and the static build use the visible brand link and heading.
 * No station data, account fields or shared map parameters belong in a card. */
export function publicPageTags(url: string, title: string, heading: string, description: string): string {
  const page = {
    '@context': 'https://schema.org', '@type': 'WebPage', name: heading, url, inLanguage: 'en',
    breadcrumb: {'@type': 'BreadcrumbList', itemListElement: [
      {'@type': 'ListItem', position: 1, name: 'SkipperCast', item: 'https://skippercast.com/'},
      {'@type': 'ListItem', position: 2, name: heading, item: url},
    ]},
  };
  return `<meta property="og:type" content="website"><meta property="og:site_name" content="SkipperCast">
<meta property="og:title" content="${escape(title)}"><meta property="og:description" content="${escape(description)}"><meta property="og:url" content="${escape(url)}">
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${escape(title)}"><meta name="twitter:description" content="${escape(description)}">
<script type="application/ld+json">${JSON.stringify(page).replaceAll('<', '\\u003c')}</script>`;
}
