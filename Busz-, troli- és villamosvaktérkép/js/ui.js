/*
 * Közös felületi segédek a terelési és a tervező oldalhoz: értesítés, megerősítés,
 * fájlba mentés, böngészőtároló. Mindegyik helyben és claude.ai Artifactként is működik.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (tag === 'button') e.type = 'button';
    return e;
  }

  // ------------------------------------------------------------------ értesítés

  let toastTimer = null;
  function toast(msg, ms = 2800) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ------------------------------------------------------------------ megerősítés

  // A böngésző confirm() ablakát a claude.ai Artifact nem mutatja meg (ott mindig „Mégse” lenne),
  // ezért saját párbeszédablak. A választ a gombok közvetlenül adják: a dialog 'close' eseménye
  // késhet (pl. háttérlapon), arra nem építünk.
  let dlg = null, askResolve = null;

  function dialog() {
    if (dlg) return dlg;
    dlg = el('dialog', 'ask');
    dlg.id = 'askDialog';
    dlg.setAttribute('aria-labelledby', 'askText');
    const text = el('p');
    text.id = 'askText';
    const row = el('div', 'ask-actions');
    const cancel = el('button', 'btn', 'Mégse');
    cancel.id = 'askCancel';
    const ok = el('button', 'btn primary', 'Igen');
    ok.id = 'askOk';
    row.append(cancel, ok);
    dlg.append(text, row);
    document.body.append(dlg);
    ok.addEventListener('click', () => answer(true));
    cancel.addEventListener('click', () => answer(false));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); answer(false); }); // Esc
    // Más módon bezárva: Mégse. (Egy késve érkező 'close' a már újra megnyitott ablakot ne zárja be.)
    dlg.addEventListener('close', () => { if (!dlg.open) answer(false); });
    return dlg;
  }

  function answer(ok) {
    const resolve = askResolve;
    askResolve = null;
    if (dlg && dlg.open) dlg.close();
    if (resolve) resolve(ok);
  }

  /** Igen/Mégse kérdés az oldalon belül: Promise<boolean>. */
  function ask(message, okLabel = 'Igen') {
    const d = dialog();
    answer(false); // egy korábbi, megválaszolatlan kérdés: Mégse
    $('askText').textContent = message;
    $('askOk').textContent = okLabel;
    d.showModal();
    $('askCancel').focus();
    return new Promise((resolve) => { askResolve = resolve; });
  }

  const isAsking = () => !!(dlg && dlg.open);

  // ------------------------------------------------------------------ fájlba mentés

  // claude.ai Artifactben a lap maga nem indíthat letöltést: ott az Artifact letöltési funkciója
  // menti a fájlt (rákérdez a mentésre). Máshol (helyben) nincs window.claude: sima letöltés.
  const inArtifact = !!(window.claude && typeof window.claude.use === 'function');
  const downloads = inArtifact ? window.claude.use('downloads').catch(() => null) : Promise.resolve(null);

  async function saveFile(filename, data, type = 'application/json') {
    if (inArtifact) {
      const dl = await downloads;
      if (!dl) { toast('A fájlba mentés itt nem érhető el. A böngészőben (Mentés gomb) ettől még elmentheted.', 5000); return; }
      try {
        await dl.save({ filename, data });
        toast('A fájl letöltve.');
      } catch (e) {
        const code = e && e.code;
        if (code === 'declined') return; // a mentési ablakban a Mégse
        toast(code === 'rate_limited' ? 'Már nyitva van egy mentési ablak.' : 'A fájlba mentés most nem sikerült.');
      }
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type }));
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** Fájlnévnek való alak: „Új körjárat Zuglóban” → „uj-korjarat-zugloban”. */
  function slug(s, fallback) {
    return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || fallback;
  }

  // ------------------------------------------------------------------ böngészőtároló

  const store = {
    load(key, fallback) {
      try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
    },
    save(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* privát mód, tele tároló */ }
    },
  };

  window.UI = { $, el, toast, ask, isAsking, saveFile, slug, store };
})();
