// AGE-5688: inlined in the guest page (scripts/guest-editions.mjs), under a hash in its script policy. For about a minute
// of a rollout the site answers from two versions, and a page from the new one can ask the old one for files it lacks.
// One missing module stops the whole app before any of its own code runs, so this part cannot live in a file.
(() => {
  const app = document.currentScript.dataset.app, key = 'sc-reopened', wait = 1000, again = 600000;
  const splash = () => document.querySelector('#root .splash'), page = document.documentElement;
  let busy = false;
  // Reload at most once in ten minutes in this tab. Without storage, never: the button is left to the visitor.
  function reloadOnce() {
    try {
      const last = Number(sessionStorage.getItem(key));
      if (last && Date.now() - last < again) return false;
      sessionStorage.setItem(key, String(Date.now()));
      if (!sessionStorage.getItem(key)) return false;
    } catch { return false; }
    location.reload();
    return true;
  }
  function explain() {
    let box = splash();
    // The port list can stand without the planner, but then no port in it opens. Say so in its place.
    if (!box && page.hasAttribute('data-reopen')) {
      box = document.createElement('main');
      box.className = 'splash';
      document.querySelector('#root').replaceChildren(box);
    }
    if (!box) return;
    const text = document.createElement('p'), button = document.createElement('button'), title = document.createElement('h1');
    title.textContent = 'SkipperCast';
    text.lang = button.lang = 'en';
    text.setAttribute('role', 'alert');
    text.textContent = navigator.onLine === false ? 'You are offline. Reconnect, then try again.'
      : 'Part of this page did not load. We may be updating the site. Wait a minute, then try again.';
    button.className = 'primary';
    button.textContent = 'Try again';
    button.addEventListener('click', () => location.reload());
    box.replaceChildren(title, text, button);
  }
  async function recover(retry) {
    if (busy) return;
    busy = true;
    await new Promise(done => setTimeout(done, wait));
    if (retry) try { await import(app); busy = false; return; } catch { /* Still missing. */ }
    // A dropped file is the starter's work (slow-start.js): it fetches each one, then reopens. Do not reload under it.
    // It may have arrived only now, after the app left word (data-reopen). For a file this version of the site does not
    // have, it marks that word 'gone' and sends 'sc-missing' itself.
    if ((retry || page.getAttribute('data-reopen') === '') && window.guestReopen?.()) { busy = false; return; }
    if (navigator.onLine === false || !reloadOnce()) { explain(); busy = false; }
  }
  // A module script reports a missing file anywhere in its graph as an error on its own element.
  addEventListener('error', event => { if (event.target?.type === 'module') void recover(true); }, true);
  // The app runs, but a part it loads later is missing.
  addEventListener('sc-missing', () => void recover(false));
})();
