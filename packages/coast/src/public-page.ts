import {escape} from './information.ts';

const image = 'https://skippercast.com/skippercast-preview.jpg';
const imageAlt = 'The SkipperCast hook beside a buoy on a coastal chart. Plan your next fishing day.';

/** Both the Worker and the static build use the visible brand link and heading.
 * No station data, account fields or shared map parameters belong in a card. */
export function publicPageTags(url: string, title: string, heading: string, description: string, parents: readonly {name: string; url: string}[] = []): string {
  const page = {
    '@context': 'https://schema.org', '@type': 'WebPage', name: heading, url, inLanguage: 'en',
    breadcrumb: {'@type': 'BreadcrumbList', itemListElement: [
      {'@type': 'ListItem', position: 1, name: 'SkipperCast', item: 'https://skippercast.com/'},
      ...[...parents, {name: heading, url}].map((crumb, i) => ({'@type': 'ListItem', position: i + 2, name: crumb.name, item: crumb.url})),
    ]},
  };
  return `<meta property="og:type" content="website"><meta property="og:site_name" content="SkipperCast">
<meta property="og:title" content="${escape(title)}"><meta property="og:description" content="${escape(description)}"><meta property="og:url" content="${escape(url)}">
<meta property="og:image" content="${image}"><meta property="og:image:alt" content="${escape(imageAlt)}">
<meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escape(title)}"><meta name="twitter:description" content="${escape(description)}">
<meta name="twitter:image" content="${image}"><meta name="twitter:image:alt" content="${escape(imageAlt)}">
<script type="application/ld+json">${JSON.stringify(page).replaceAll('<', '\\u003c')}</script>`;
}
