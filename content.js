// Swedish -> English subtitles for TV4 Play.
//
// The player (Shaka) loads subtitle cues about a minute ahead of playback into
// video.textTracks, and draws the current one into #html-subtitles. We translate
// the upcoming cues ahead of time with Chrome's on-device Translator, so the
// English line is already cached when its cue comes up.
//
// With "Smarter translation" on, a second pass rewrites those lines with
// Chrome's on-device language model (Gemini Nano), a few cues at a time and
// with the dialogue before them as context, so idioms and slang come out as
// English rather than word for word. The plain translation is shown until the
// smarter one is ready, and whenever the model is unavailable.
(() => {
  if (window.__kamel) return;
  window.__kamel = true;

  const LOOKAHEAD_S = 120;
  const SMART_BATCH = 6; // cues per request to the language model
  const SMART_CONTEXT = 4; // earlier cues sent along as context
  const SMART_PROMPT =
    'You translate Swedish TV subtitles into natural, idiomatic English subtitles. ' +
    'You get numbered Swedish lines, each followed by a rough machine translation, ' +
    'and sometimes the dialogue that came just before them. Translate the meaning, ' +
    'not the words: render idioms and slang the way an English speaker would say them, ' +
    'use the earlier dialogue to work out who and what is meant, keep names as they are, ' +
    'and keep each line short enough to read as a subtitle. Do not add or explain anything. ' +
    'Reply with exactly one English line per number, formatted "N: text", and nothing else.';
  const root = document.documentElement;

  const cache = new Map(); // normalised Swedish cue text -> English
  // Settings arrive from bridge.js (see there); these are the defaults.
  let on = true;
  let smart = false;
  let sizeScale = 1;

  const smartCache = new Map(); // Swedish cue text (see key) -> smarter English
  let model = null;
  let modelCreating = null;
  let nextModelAttempt = 0;
  let smartProblem = '';
  let smartBusy = false;
  let smartAnnounced = false;

  let translator = null;
  let creating = null;
  let announceRun = 0;
  let announcedVideo = null;
  let nextCreateAttempt = 0;
  let problem = '';
  let busy = false;
  let shown = null;
  let observed = null;

  const box = document.createElement('div');
  box.className = 'kamel-box';
  const line = box.appendChild(document.createElement('span'));

  const norm = (text) =>
    text.split('\n').map((l) => l.replace(/<[^>]+>/g, '').trim()).filter(Boolean).join('\n');

  // Line breaks differ between the track and what the player draws.
  const key = (text) => text.replace(/\s+/g, ' ');

  // Two speakers ("-Hej." / "-Hej.") stay on separate lines; a sentence that
  // was just wrapped over two lines is translated as one.
  function splitParts(text) {
    const lines = text.split('\n');
    return lines.length > 1 && lines.every((l) => l.startsWith('-')) ? lines : [lines.join(' ')];
  }

  const subsContainer = () => document.getElementById('html-subtitles');

  function findVideo() {
    const videos = [...document.querySelectorAll('video')];
    return videos.find((v) => !v.paused) || videos[0] || null;
  }

  function findTrack(video) {
    if (!video) return null;
    return [...video.textTracks].find((t) => t.cues && t.cues.length) || null;
  }

  // What the player is showing right now, in Swedish.
  function currentText() {
    const hs = subsContainer();
    if (hs) {
      return norm([...hs.children].filter((c) => c !== box).map((c) => c.textContent).join('\n'));
    }
    const track = findTrack(findVideo());
    if (!track || !track.activeCues) return '';
    return [...new Set([...track.activeCues].map((c) => norm(c.text)))].join('\n');
  }

  // Next thing worth translating: what is on screen first, then upcoming cues.
  function nextUntranslated() {
    const now = currentText();
    if (now && !cache.has(now)) return now;
    const video = findVideo();
    const track = findTrack(video);
    if (!track) return null;
    const t = video.currentTime;
    for (const cue of track.cues) {
      if (cue.endTime < t - 1) continue;
      if (cue.startTime > t + LOOKAHEAD_S) break;
      const text = norm(cue.text);
      if (text && !cache.has(text)) return text;
    }
    return null;
  }

  async function getTranslator() {
    if (translator) return translator;
    if (!('Translator' in self)) {
      problem = 'This Chrome has no built-in translator (needs Chrome 138 or newer)';
      return null;
    }
    if (creating) return creating;
    if (Date.now() < nextCreateAttempt) return null;
    nextCreateAttempt = Date.now() + 3000;
    creating = Translator.create({ sourceLanguage: 'sv', targetLanguage: 'en' }).then(
      (t) => {
        problem = '';
        return (translator = t);
      },
      () => {
        // Usually: the language pack still needs downloading, which Chrome only
        // starts after a click or key press on the page. We retry on the next tick.
        problem = 'Translator not ready: click the page once so Chrome can download Swedish';
        return null;
      },
    ).finally(() => { creating = null; });
    return creating;
  }

  // Corner badge shown for a few seconds when translation is switched on or a
  // video starts. It runs one real translation first, so "on" means it works.
  async function announce() {
    const run = ++announceRun;
    toast('Checking translator…', 5000);
    let message = '';
    try {
      const tr = await getTranslator();
      if (tr) {
        await tr.translate('Hej');
        message = 'English subtitles on';
      }
    } catch {
      translator = null;
      problem = 'Translator stopped responding, retrying';
    }
    if (run !== announceRun || !on) return;
    toast((message || problem || 'Translator not ready yet'), 5000);
  }

  async function translateCue(tr, text) {
    const out = [];
    for (const part of splitParts(text)) out.push((await tr.translate(part)).trim());
    return out.join('\n');
  }

  async function pump() {
    if (busy || !on) return;
    busy = true;
    try {
      const tr = await getTranslator();
      if (!tr) return;
      for (let text; on && (text = nextUntranslated()); ) {
        let english = text;
        try {
          english = await translateCue(tr, text);
        } catch {
          translator = null; // session died; a new one is created on the next tick
          break;
        }
        if (cache.size > 5000) cache.clear();
        cache.set(text, english);
        render();
      }
    } finally {
      busy = false;
    }
  }

  async function getModel() {
    if (model) return model;
    if (!('LanguageModel' in self)) {
      smartProblem = 'Smarter translation needs Chrome\'s on-device AI, which this Chrome does not have';
      return null;
    }
    if (modelCreating) return modelCreating;
    if (Date.now() < nextModelAttempt) return null;
    nextModelAttempt = Date.now() + 10000;
    const options = {
      initialPrompts: [{ role: 'system', content: SMART_PROMPT }],
      expectedOutputs: [{ type: 'text', languages: ['en'] }],
    };
    // A low temperature keeps it from getting creative; not every Chrome lets a
    // page set it, so fall back to the defaults.
    modelCreating = LanguageModel.create({ ...options, temperature: 0.2, topK: 3 })
      .catch(() => LanguageModel.create(options))
      .then(
        (m) => {
          smartProblem = '';
          return (model = m);
        },
        () => {
          // Usually: the model still needs downloading (a few GB), which Chrome
          // only starts after a click or key press on the page.
          smartProblem = 'Smarter translation not ready: click the page once so Chrome can download its AI model';
          return null;
        },
      ).finally(() => { modelCreating = null; });
    return modelCreating;
  }

  // The next few cues that have a plain translation but no smarter one yet,
  // plus the cues just before them for context.
  function nextSmartBatch() {
    const video = findVideo();
    const track = findTrack(video);
    if (!track) return null;
    const cues = track.cues;
    const t = video.currentTime;
    const texts = [];
    let first = -1;
    for (let i = 0; i < cues.length && texts.length < SMART_BATCH; i++) {
      if (cues[i].endTime < t - 1) continue;
      if (cues[i].startTime > t + LOOKAHEAD_S) break;
      const text = norm(cues[i].text);
      if (!text || smartCache.has(key(text)) || texts.includes(text)) continue;
      if (!cache.has(text)) break; // the plain pass has not got this far yet
      if (first < 0) first = i;
      texts.push(text);
    }
    if (!texts.length) return null;
    const context = [];
    for (let i = first - 1; i >= 0 && context.length < SMART_CONTEXT; i--) {
      const text = norm(cues[i].text);
      if (text && text !== context[0] && !texts.includes(text)) context.unshift(text);
    }
    return { texts, context };
  }

  async function smartTranslate(lm, { texts, context }) {
    const flat = (text) => key(text);
    let prompt = '';
    if (context.length) {
      prompt += 'Earlier dialogue, for context only:\n';
      for (const text of context) {
        const english = smartCache.get(key(text)) ?? cache.get(text);
        prompt += flat(text) + (english ? '  =>  ' + flat(english) : '') + '\n';
      }
      prompt += '\nTranslate these:\n';
    }
    // One numbered item per speaker line; the leading dash is put back by us.
    const items = [];
    texts.forEach((text, cue) => {
      const rough = (cache.get(text) || '').split('\n');
      splitParts(text).forEach((part, j) => {
        const dash = part.startsWith('-');
        const strip = (s) => (s || '').replace(/^-\s*/, '');
        items.push({ cue, dash, sv: dash ? strip(part) : part, rough: dash ? strip(rough[j]) : rough[j] || '' });
      });
    });
    prompt += items.map((it, n) => `${n + 1}: ${it.sv}\n   (rough: ${it.rough})`).join('\n');

    // Each request starts from a fresh copy of the session, so the model's
    // limited memory never fills up over an episode.
    const session = await lm.clone();
    let reply;
    try {
      reply = await session.prompt(prompt);
    } finally {
      session.destroy();
    }
    for (const row of reply.split('\n')) {
      const m = row.match(/^\s*(\d+)\s*[:.)]\s*(.+)$/);
      const item = m && items[m[1] - 1];
      if (!item || item.english) continue;
      const english = m[2].replace(/\s*\(rough:.*$/i, '').replace(/^-\s*/, '').trim();
      // A reply much longer than the line is the model rambling; skip it.
      if (english && english.length <= Math.max(60, item.sv.length * 3)) item.english = english;
    }
    texts.forEach((text, cue) => {
      const mine = items.filter((it) => it.cue === cue);
      // Any line the model skipped or mangled keeps its plain translation.
      const english = mine.every((it) => it.english)
        ? mine.map((it) => (it.dash ? '-' : '') + it.english).join('\n')
        : cache.get(text);
      if (smartCache.size > 5000) smartCache.clear();
      smartCache.set(key(text), english);
    });
  }

  async function smartPump() {
    if (smartBusy || !on || !smart) return;
    smartBusy = true;
    try {
      const lm = await getModel();
      if (!smartAnnounced && (lm || smartProblem)) {
        smartAnnounced = true;
        if (on && smart) toast(lm ? 'Smarter translation on' : smartProblem, 5000);
      }
      if (!lm) return;
      for (let batch; on && smart && (batch = nextSmartBatch()); ) {
        try {
          await smartTranslate(lm, batch);
        } catch (err) {
          console.warn('[kamel] smarter translation failed', err);
          try { lm.destroy(); } catch {}
          model = null; // a new session is created on a later tick
          break;
        }
        render();
      }
    } finally {
      smartBusy = false;
    }
  }

  function render() {
    const text = on ? currentText() : '';
    const out = text ? (smart && smartCache.get(key(text))) || (cache.get(text) ?? text) : '';
    if (out !== shown) {
      shown = out;
      line.textContent = out;
      box.classList.toggle('kamel-has-text', !!out);
    }
    if (text && !cache.has(text)) pump();
  }

  // Keep the box attached and sized. The player re-creates its elements when
  // you change episode, so this runs on a timer rather than once.
  function mount() {
    const video = findVideo();
    const hs = subsContainer();
    const parent = hs || (video && video.parentElement);
    if (!parent) return;
    if (video && video !== announcedVideo) {
      announcedVideo = video;
      if (on) announce();
    }
    if (box.parentElement !== parent) parent.appendChild(box);
    box.classList.toggle('kamel-floating', !hs);
    const size = Math.max(14, Math.round(video ? video.clientHeight * 0.045 * sizeScale : 24)) + 'px';
    if (box.style.fontSize !== size) box.style.fontSize = size;

    if (hs && hs !== observed) {
      observer.disconnect();
      observer.observe(hs, { childList: true, subtree: true, characterData: true });
      observed = hs;
    }
    const track = findTrack(video);
    if (track && !track.__kamel) {
      track.__kamel = true;
      track.addEventListener('cuechange', render);
    }
  }

  const observer = new MutationObserver((records) => {
    // Ignore our own writes to the box.
    if (records.some((r) => !box.contains(r.target))) render();
  });

  let toastTimer = 0;
  const toastEl = document.createElement('div');
  toastEl.className = 'kamel-toast';
  toastEl.appendChild(document.createElement('span')).textContent = '🐫';
  const toastText = toastEl.appendChild(document.createElement('span'));
  function toast(message, ms) {
    toastText.textContent = message;
    // Inside the fullscreen element when there is one, or it would not be visible.
    const host = document.fullscreenElement || document.body;
    if (toastEl.parentElement !== host) host.appendChild(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.remove(), ms);
  }

  function announceOff() {
    announceRun++;
    toast('English subtitles off', 3000);
  }

  function readSettings() {
    let s = {};
    try { s = JSON.parse(root.dataset.kamel || '{}'); } catch {}
    const was = on;
    on = s.on !== false;
    if (on !== was && announcedVideo) on ? announce() : announceOff();
    const wasSmart = smart;
    smart = !!s.smart;
    if (smart && !wasSmart) smartAnnounced = false;
    sizeScale = (Number.isFinite(s.size) ? s.size : 100) / 100;
    root.classList.toggle('kamel-on', on);
    root.classList.toggle('kamel-dual', !!s.dual);
    root.style.setProperty('--kamel-bg', String((Number.isFinite(s.bg) ? s.bg : 70) / 100));
    mount();
    render();
  }

  function setOn(value) {
    on = value;
    root.classList.toggle('kamel-on', on);
    render();
    // Hand the change to bridge.js so it is saved and the settings pane agrees.
    root.dataset.kamelSet = JSON.stringify({ on });
    document.dispatchEvent(new Event('kamel-set'));
  }

  document.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyT' || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    const el = e.target;
    if (el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    setOn(!on);
    on ? announce() : announceOff();
  }, true);

  document.addEventListener('kamel-settings', readSettings);
  readSettings();
  setInterval(() => {
    try {
      mount();
      render();
      pump();
      smartPump();
    } catch (err) {
      console.warn('[kamel]', err);
    }
  }, 500);
})();
