// Share the approved icon bytes with the guest installation. Its static
// files have long cache lifetimes, so new icons need their own URLs.
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const read = path => readFile(path,'utf8');
const web = path => new URL('../dist/' + path,import.meta.url);
const site = 'https://skippercast.com';
const images = {
  'art/cast-eye.svg': 'app-icon.svg',
  'art/cast-eye-reverse.svg': 'cast-eye-reverse.svg',
  'art/cast-eye-192.png': 'app-icon-192.png',
  'art/cast-eye-512.png': 'app-icon-512.png',
  'art/cast-eye-maskable.png': 'app-icon-maskable-512.png',
  'art/cast-eye-mono.png': 'app-icon-monochrome-512.png',
  'art/cast-eye-touch.png': 'apple-touch-icon.png'
};

function replace(text, from, to) {
  if (text.split(from).length !== 2) throw Error('Check guest brand input ' + from);
  return text.replace(from, () => to);
}

// Keep the guide's own words. Guides without a description lead with a
// question. The HTML already encodes ampersands, but text can contain quotes.
function guidePreview(page, body) {
  if (!/^(ports|species)\//.test(page)) return '';
  const title = body.match(/<title>([^<]+)<\/title>/)?.[1];
  const summary = body.match(/<meta name="description" content="([^"]+)"/)?.[1] ??
    body.match(/<summary><h3>([^<]+)<\/h3>/)?.[1];
  if (!title?.trim() || !summary?.trim()) throw Error('Check guest guide preview ' + page);
  return '<meta property="og:title" content="' + title.replaceAll('"','&quot;') + '">' +
    '<meta property="og:description" content="' + summary.replaceAll('"','&quot;') + '">';
}

export async function addGuestBrand(dist) {
  const entry = join(dist,'server/edition.mjs');
  const edition = JSON.parse((await read(entry)).match(/^export default (.*);\n?$/)[1]);
  const {scope,staticFiles} = edition;
  if (!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(scope)) throw Error('Unknown guest scope');
  const root = join(dist,'client',scope);
  const add = async (name,bytes) => {
    await writeFile(join(root,name),bytes,{flag:'wx'});
    staticFiles.push(name);
  };

  const home = await read(web('landing.html'));
  const title = home.match(/<title>([^<]+)<\/title>/)[1];
  const description = home.match(/<meta name="description" content="([^"]+)"/)[1];
  const tags = home.match(/<meta (?:property="og|name="twitter):[^>]+>/g);
  const data = JSON.parse(home.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
  const share = tags.join('\n') + '\n<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
  const icons = home.match(/<link rel="(?:mask-)?icon"[^>]+>/g).join('\n')
    .replace('"/favicon.svg"', '"' + scope + 'art/cast-eye.svg"');
  const manifest = JSON.parse(await read(join(root,'app.webmanifest')));
  if ([manifest.id, manifest.scope, manifest.start_url].some(path => path !== scope)) throw Error('Check guest install identity');
  for (const [name,source] of Object.entries(images)) await add(name,await readFile(web(source)));
  // Older home-screen installs can still request the original art URLs.
  // Refresh these existing entries only in the built copy. Cached copies
  // can persist, so new installs keep their dedicated Cast Eye addresses.
  for (const [name,source] of Object.entries({
    'mark.svg':'app-icon.svg', 'icon-192.png':'app-icon-192.png',
    'icon-512.png':'app-icon-512.png', 'mask-512.png':'app-icon-maskable-512.png'
  })) {
    if (!staticFiles.includes('art/'+name)) throw Error('Unknown guest icon '+name);
    await writeFile(join(root,'art',name),await readFile(web(source)));
  }
  manifest.name = 'SkipperCast';
  manifest.description = description;
  const standard = JSON.parse(await read(web('manifest.webmanifest')));
  manifest.icons = standard.icons.map(icon => {
    const image = Object.keys(images).find(name => '/' + images[name] === icon.src);
    if (!image) throw Error('Missing guest icon for ' + icon.src);
    return {...icon,src:scope + image};
  });
  await add('cast-eye.webmanifest', JSON.stringify(manifest) + '\n');

  // The new guest entry has a new module hash and its own shell cache.
  // Do not change its region cache, noindex, legacy URLs or saved downloads.
  const links = icons + '\n<link rel="apple-touch-icon" sizes="180x180" href="' + scope + 'art/cast-eye-touch.png">';
  const prior = edition.html.match(/<meta name="description"[^>]*>\n<title>[^<]+<\/title>\n<link rel="icon"[^>]+>\n<link rel="apple-touch-icon"[^>]+>/)[0];
  edition.html = replace(edition.html,prior,
    '<meta name="description" content="' + description + '">\n<title>' + title + '</title>\n' + links + '\n' + share);
  // Chromium can stop reading at <body> and draw an empty background first. Hold drawing until the loading shell in
  // #root has been read (AGE-6431, F29). Other browsers ignore this link.
  edition.html = replace(edition.html,'</head>','<link rel="expect" href="#root" blocking="render">\n</head>');
  edition.html = replace(edition.html,scope + 'app.webmanifest',scope + 'cast-eye.webmanifest');
  edition.sw = replace(edition.sw,"'/app.webmanifest'", "'/cast-eye.webmanifest'");
  edition.sw = replace(edition.sw,"'/art/mark.svg'",
    "'/art/cast-eye.svg','/art/cast-eye-reverse.svg','/art/cast-eye-touch.png','/art/cast-eye-mono.png'");
  for (const [old,next] of [['icon-192','cast-eye-192'],['icon-512','cast-eye-512'],['mask-512','cast-eye-maskable']]) {
    edition.sw = replace(edition.sw,"'/art/" + old + ".png'", "'/art/" + next + ".png'");
  }

  for (const page of staticFiles.filter(key => !key.includes('.'))) {
    if (!/^[a-z-]+(?:\/[a-z-]+)?$/.test(page)) throw Error('Check guest page name');
    const path = join(root,page + '.html');
    const body = (await read(path)).replaceAll(scope + 'art/coasts/small/', scope + 'art/coasts/small/ivory-');
    const old = '<link rel="icon" href="' + scope + 'art/mark.svg">';
    const preview = guidePreview(page,body) + '<meta property="og:image" content="' + site + '/skippercast-preview.jpg">' +
      '<meta name="twitter:card" content="summary_large_image">' +
      '<meta name="twitter:image" content="' + site + '/skippercast-preview.jpg">';
    let updated = replace(body,old,links + '\n' + preview);
    // The rules page lists the official sources. It has no date or area to
    // check and no species filter, so the link must not promise them.
    if (page.startsWith('species/')) updated = replace(updated,
      'rules?species=' + page.slice(8) + '">Check by date and area ','rules">Official rules ');
    await writeFile(path,updated.replaceAll(scope + 'art/mark.svg',scope + 'art/cast-eye-reverse.svg'));
  }
  await writeFile(entry,'export default ' + JSON.stringify(edition) + ';\n');
}
