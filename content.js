// Swedish -> English subtitles for TV4 Play and SVT Play.
//
// Both players load subtitle cues ahead of playback into video.textTracks (TV4
// about a minute ahead, SVT about half a minute) and draw the current one into
// an element of their own: #html-subtitles on TV4, the parent of
// .video-player__text-tracks on SVT. We translate the upcoming cues ahead of
// time with Chrome's on-device Translator, so the English line is already
// cached when its cue comes up.
//
// With "Smarter translation" on, a second pass rewrites those lines with
// Chrome's on-device language model (Gemini Nano), a few cues at a time and
// with the dialogue before them as context, so idioms and expressions come out
// as English rather than word for word. The plain translation is shown until
// the smarter one is ready, and whenever the model is unavailable.
// test/ has a page that runs this pass over a list of test sentences.
(() => {
  if (window.__kamel) return;
  window.__kamel = true;

  const LOOKAHEAD_S = 120;
  const SMART_BATCH = 6; // cues per request to the language model
  const SMART_CONTEXT = 4; // earlier cues sent along as context
  // The model is an editor, not a translator: it gets the plain translation as
  // a draft and is told to leave it alone unless it is wrong. Left to translate
  // freely it dresses plain lines up in slang ("Han är död" -> "He's kicked the
  // bucket") and now and then flips a sentence's meaning.
  const SMART_PROMPT =
    'You are a careful editor of English subtitles for Swedish TV. You get numbered ' +
    'Swedish subtitle lines, each followed by a draft English translation, and sometimes ' +
    'the dialogue that came just before them. For each line give the final English subtitle.\n' +
    'Rules:\n' +
    '- Most drafts are already right. If the draft is correct and reads naturally, repeat it unchanged.\n' +
    '- Change a draft only when it translates a Swedish idiom or expression word for word, ' +
    'picks the wrong sense of a word, is not grammatical English, or makes no sense in the dialogue.\n' +
    '- Say what the Swedish says and nothing more. Plain Swedish becomes plain English: never add ' +
    'slang, idioms, jokes, swearing or emphasis that the Swedish does not have.\n' +
    '- Never change the meaning. A negated line (inte, aldrig, ingen, inget) stays negated, a line ' +
    'that is not negated stays that way, and a question stays a question.\n' +
    '- Keep names as they are, and keep each line short enough to read as a subtitle.\n' +
    'Reply with exactly one English line per number, formatted "N: text", and nothing else.';
  // A worked example, given to the model as an earlier exchange.
  const SMART_EXAMPLE = [
    ['Han är död.', 'He is dead.', 'He is dead.'],
    ['Det är ingen ko på isen.', 'There is no cow on the ice.', "There's no rush."],
    ['Jag har inte sett henne sedan dess.', "I haven't seen her since then.", "I haven't seen her since then."],
    ['Han har tagit sitt förnuft till fånga.', 'He has taken his reason captive.', 'He has come to his senses.'],
    ['Vi ses i morgon.', 'See you tomorrow.', 'See you tomorrow.'],
    ['Hon ljuger aldrig.', 'She never lies.', 'She never lies.'],
  ];
  const smartLine = (n, swedish, draft) => `${n}: ${swedish}\n   (draft: ${draft})`;

  // Words that negate a sentence. Used to catch the model flipping a meaning.
  const NEG_SV = /\b(inte|aldrig|ingen|inget|inga|ingenting|ingenstans|ej|icke|varken|knappt|knappast)\b/i;
  const NEG_EN = /\b(not|never|no|nobody|nothing|none|nowhere|neither|nor|without|hardly|barely|cannot)\b|n['’]t\b/i;
  // "No, I mean it." answers a question; it does not negate the sentence.
  const negatedEn = (s) => NEG_EN.test(s.replace(/\bno\b\s*([,.!?]|$)/gi, ' '));
  // Words that carry no meaning of their own, including the negations above.
  const FILLER = new Set(('a an the i you he she it we they me him her us them my your his its our their ' +
    'this that these those there here is am are was were be been being do does did have has had will would ' +
    'can could shall should may might must to of in on at for with and or but so if as than then just really ' +
    'very too also still yet already ever s m re ve ll d t not no never nobody nothing none nowhere neither ' +
    'nor without hardly barely cannot don doesn didn isn aren wasn weren won wouldn couldn shouldn haven ' +
    'hasn hadn ain').split(' '));
  // Rough word stem, so that "lies" and "lying", "love" and "loves" count as one word.
  const stem = (w) => w.replace(/ying$/, 'ie').replace(/(ing|ed|s)$/, '').replace(/e$/, '') || w;
  const meaningWords = (s) => new Set(s.toLowerCase().split(/[^a-z]+/).filter((w) => w && !FILLER.has(w)).map(stem));
  // True when two English lines are the same sentence give or take a negation:
  // "I know." / "I don't know."
  function sameWords(a, b) {
    const one = meaningWords(a);
    const two = meaningWords(b);
    const fewest = Math.min(one.size, two.size);
    if (!fewest) return one.size === two.size;
    return [...one].filter((w) => two.has(w)).length / fewest >= 0.5;
  }
  // Has the model flipped the meaning of a line? It has if its line is negated
  // and the Swedish is not (or the other way round), while the plain translation
  // agrees with the Swedish and uses the same words as the model. Different
  // words mean a rewritten expression, which may rightly gain or lose a "not":
  // "Det skiter jag i" is "I don't care". The price is that a flip which also
  // swaps in a synonym ("I'm scared" -> "I'm not afraid") gets through.
  function flipped(swedish, plain, english) {
    const negated = NEG_SV.test(swedish);
    return negatedEn(english) !== negated && negatedEn(plain) === negated && sameWords(plain, english);
  }

  const root = document.documentElement;
  // SVT's player has its title in the top left corner, where our badge goes.
  root.classList.toggle('kamel-svt', location.hostname.endsWith('svtplay.se'));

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
  // was just wrapped over two lines is translated as one. TV4 marks a speaker
  // with a hyphen, SVT with an en dash.
  const DASH = /^[-–]\s*/;
  function splitParts(text) {
    const lines = text.split('\n');
    return lines.length > 1 && lines.every((l) => DASH.test(l)) ? lines : [lines.join(' ')];
  }

  // The element the player draws its subtitle lines into.
  const tv4Subs = () => document.getElementById('html-subtitles');
  const svtSubs = () => {
    const marker = document.querySelector('.video-player__text-tracks');
    return marker && marker.parentElement;
  };
  const subsContainer = () => tv4Subs() || svtSubs();

  // The elements holding the lines SVT's player is showing, one per line. Its
  // class names are generated, so go by shape: a line is the nearest element
  // around a piece of text that is not inline (so italics stay in their line).
  function svtLineElements(container) {
    const found = [];
    for (const child of container.children) {
      if (child === box || child.classList.contains('video-player__text-tracks')) continue;
      const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
      for (let node; (node = walker.nextNode()); ) {
        if (!node.nodeValue.trim()) continue;
        let el = node.parentElement;
        while (el !== child && getComputedStyle(el).display.startsWith('inline')) el = el.parentElement;
        if (!found.includes(el)) found.push(el);
      }
    }
    return found;
  }

  function findVideo() {
    const videos = [...document.querySelectorAll('video')];
    return videos.find((v) => !v.paused) || videos[0] || null;
  }

  // Every loaded cue, in the order they are shown. TV4 has one subtitle track.
  // SVT has two ("Svenska" and "Svenska (allt tal)") and keeps both loaded
  // whichever is chosen, so we translate both; they mostly share their lines.
  function findCues(video) {
    if (!video) return [];
    const tracks = [...video.textTracks].filter((t) => t.cues && t.cues.length);
    if (tracks.length === 1) return tracks[0].cues;
    return tracks.flatMap((t) => [...t.cues]).sort((a, b) => a.startTime - b.startTime);
  }

  // What the player is showing right now, in Swedish.
  function currentText() {
    const hs = tv4Subs();
    if (hs) {
      return norm([...hs.children].filter((c) => c !== box).map((c) => c.textContent).join('\n'));
    }
    // Read from the page rather than the tracks: only the page knows which
    // track is chosen, or that subtitles are switched off.
    const svt = svtSubs();
    if (svt) return norm(svtLineElements(svt).map((el) => el.textContent).join('\n'));
    const video = findVideo();
    if (!video) return '';
    const active = [...video.textTracks].flatMap((t) => [...(t.activeCues || [])]);
    return [...new Set(active.map((c) => norm(c.text)))].join('\n');
  }

  // Next thing worth translating: what is on screen first, then upcoming cues.
  function nextUntranslated() {
    const now = currentText();
    if (now && !cache.has(now)) return now;
    const video = findVideo();
    const t = video ? video.currentTime : 0;
    for (const cue of findCues(video)) {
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
      initialPrompts: [
        { role: 'system', content: SMART_PROMPT },
        { role: 'user', content: SMART_EXAMPLE.map(([sv, draft], n) => smartLine(n + 1, sv, draft)).join('\n') },
        { role: 'assistant', content: SMART_EXAMPLE.map(([, , final], n) => `${n + 1}: ${final}`).join('\n') },
      ],
      expectedOutputs: [{ type: 'text', languages: ['en'] }],
    };
    // Ask for no randomness (always the model's most likely wording). Chrome 156
    // accepts this from a web page but ignores it; only extension pages get to
    // set it. Kept for Chromes that honour it, with a fallback for ones that refuse.
    modelCreating = LanguageModel.create({ ...options, temperature: 0, topK: 1 })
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
    const cues = findCues(video);
    if (!cues.length) return null;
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
        const dash = (part.match(DASH) || [''])[0].trim();
        const strip = (s) => (s || '').replace(DASH, '');
        items.push({ cue, dash, sv: dash ? strip(part) : part, rough: dash ? strip(rough[j]) : rough[j] || '' });
      });
    });
    prompt += items.map((it, n) => smartLine(n + 1, it.sv, it.rough)).join('\n');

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
      const english = m[2].replace(/\s*\(draft:.*$/i, '').replace(DASH, '').trim();
      // A reply much longer than the line is the model rambling; skip it.
      if (english && english.length <= Math.max(60, item.sv.length * 3)) item.english = english;
    }
    for (const item of items) {
      if (item.english && item.rough && flipped(item.sv, item.rough, item.english)) item.english = item.rough;
    }
    texts.forEach((text, cue) => {
      const mine = items.filter((it) => it.cue === cue);
      // Any line the model skipped or mangled keeps its plain translation.
      const english = mine.every((it) => it.english)
        ? mine.map((it) => it.dash + it.english).join('\n')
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
    place();
    if (text && !cache.has(text)) pump();
  }

  // On SVT the box floats over the picture, bottom centre. When the Swedish
  // lines are shown too, move it to just under them (or just over them, when
  // they sit at the very bottom) so the two do not overlap.
  function place() {
    let top = '';
    const svt = !tv4Subs() && svtSubs();
    if (svt && shown && root.classList.contains('kamel-dual')) {
      const rects = svtLineElements(svt).map((el) => el.getBoundingClientRect()).filter((r) => r.height);
      if (rects.length) {
        const frame = svt.getBoundingClientRect();
        const under = Math.max(...rects.map((r) => r.bottom)) - frame.top + 6;
        const over = Math.min(...rects.map((r) => r.top)) - frame.top - box.offsetHeight - 6;
        top = Math.round(under + box.offsetHeight <= frame.height ? under : over) + 'px';
      }
    }
    if (box.style.top !== top) box.style.top = top;
    box.classList.toggle('kamel-placed', !!top);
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
    box.classList.toggle('kamel-floating', hs !== tv4Subs());
    const size = Math.max(14, Math.round(video ? video.clientHeight * 0.045 * sizeScale : 24)) + 'px';
    if (box.style.fontSize !== size) box.style.fontSize = size;

    if (hs && hs !== observed) {
      observer.disconnect();
      observer.observe(hs, { childList: true, subtree: true, characterData: true });
      observed = hs;
    }
    for (const track of video ? video.textTracks : []) {
      if (track.__kamel) continue;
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
