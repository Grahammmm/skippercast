// The widget picker (/widget, dist/widget.html): choose a place, preview the real widget and copy its embed code.
// The page works without this script: it then shows the Morro Bay code to edit by hand. docs/widget.md
const ORIGIN = 'https://skippercast.com';
/**
 * The frame's box. The wide layout stacks in a narrow column, so its height grows as the host's window narrows;
 * a site that strips inline styles still gets the tallest height from the attribute.
 */
export const BOXES = Object.freeze({
  compact: Object.freeze({height: 520, style: 'width:100%;max-width:340px;height:520px;border:0'}),
  wide: Object.freeze({height: 510, style: 'width:100%;max-width:860px;height:clamp(300px,calc(1030px - 100vw),510px);border:0'}),
});
const attribute = value => String(value).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));

/** The one line a site adds: a plain frame, then an ordinary link that belongs to the host page. No script. */
export function embedCode({place, name, size = 'compact', theme = 'auto', link}) {
  const box = BOXES[size], src = `${ORIGIN}/widget/${place}?size=${size}&theme=${theme}`;
  return `<iframe src="${attribute(src)}" title="${attribute(name)} conditions by SkipperCast" height="${box.height}" style="${box.style}" loading="lazy"></iframe>`
    + `<p><a href="${attribute(link)}">${attribute(name)} on SkipperCast</a></p>`;
}

/** The page the widget itself credits, so the copied link always names a page that is live. */
export function creditOf(frame, fallback) {
  try {
    const href = frame.contentDocument?.querySelector('a.credit')?.href;
    return href?.startsWith(`${ORIGIN}/`) && href !== `${ORIGIN}/` ? href : fallback;
  } catch { return fallback; }
}

export function main(doc = document) {
  const form = doc.getElementById('widget-form'), frame = doc.getElementById('widget-preview'), code = doc.getElementById('widget-code');
  const copy = doc.getElementById('widget-copy'), status = doc.getElementById('widget-status');
  const place = doc.getElementById('widget-place'), size = doc.getElementById('widget-size'), theme = doc.getElementById('widget-theme');
  const choice = () => ({place: place.value, name: place.selectedOptions[0].textContent.trim(), size: size.value, theme: theme.value});
  const show = link => { code.value = embedCode({...choice(), link}); };
  const mapLink = () => `${ORIGIN}/map?region=${place.selectedOptions[0].dataset.region}&port=${place.value}`;
  const preview = () => {
    const {place: id, name, size: box, theme: look} = choice();
    copy.disabled = true; status.textContent = '';
    show(mapLink());
    frame.title = `${name} conditions by SkipperCast`;
    frame.style.cssText = BOXES[box].style;
    frame.src = `/widget/${id}?size=${box}&theme=${look}`;
  };
  frame.addEventListener('load', () => { show(creditOf(frame, mapLink())); copy.disabled = false; });
  form.addEventListener('submit', event => event.preventDefault());
  form.addEventListener('change', preview);
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(code.value); status.textContent = 'Copied. Paste it into your page’s HTML.'; }
    catch { code.focus(); code.select(); status.textContent = 'Copy the selected code.'; }
  });
  form.hidden = false; copy.hidden = false; frame.hidden = false;
  preview();
}

if (typeof document !== 'undefined' && document.getElementById('widget-form')) main();
