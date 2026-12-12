import {escape} from './information.ts';

const image = 'https://skippercast.com/skippercast-parker-preview.jpg';
const imageAlt = 'SkipperCast — Find your next great fishing day. A fishing boat off the coast beside depth contours. Fishing grounds, weather, waves and tides at skippercast.com.';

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
<meta property="og:image" content="${image}"><meta property="og:image:alt" content="${escape(imageAlt)}">
<meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1736"><meta property="og:image:height" content="906">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escape(title)}"><meta name="twitter:description" content="${escape(description)}">
<meta name="twitter:image" content="${image}"><meta name="twitter:image:alt" content="${escape(imageAlt)}">
<script type="application/ld+json">${JSON.stringify(page).replaceAll('<', '\\u003c')}</script>`;
}
