const DEFAULTS = { on: true, dual: false, smart: false, size: 100, bg: 70 };
const $ = (id) => document.getElementById(id);

function show(s) {
  $('on').checked = s.on;
  $('dual').checked = s.dual;
  $('dual').disabled = !s.on;
  $('smart').checked = s.smart;
  $('smart').disabled = !s.on;
  showSmartStatus(s.on && s.smart);
  $('size').value = s.size;
  $('bg').value = s.bg;
  $('sizeOut').textContent = s.size + '%';
  $('bgOut').textContent = s.bg + '%';
}

const load = async () => show(await chrome.storage.local.get(DEFAULTS));

for (const id of ['on', 'dual', 'smart']) {
  $(id).addEventListener('change', (e) => chrome.storage.local.set({ [id]: e.target.checked }));
}
for (const id of ['size', 'bg']) {
  $(id).addEventListener('input', (e) => chrome.storage.local.set({ [id]: Number(e.target.value) }));
}

// Also reflects the T key being pressed while the pane is open.
chrome.storage.onChanged.addListener(load);
load();

(async () => {
  const messages = {
    available: 'Translator ready (runs on this computer).',
    downloadable: 'Chrome will download Swedish the first time you click on the player page.',
    downloading: 'Chrome is downloading the Swedish language pack.',
    unavailable: 'This Chrome cannot translate Swedish to English on-device.',
  };
  let state = 'unavailable';
  try {
    state = await Translator.availability({ sourceLanguage: 'sv', targetLanguage: 'en' });
  } catch {}
  $('status').textContent = messages[state] || messages.unavailable;
})();

// Shown only while Smarter translation is on: whether Chrome's language model
// is there to do it.
async function showSmartStatus(wanted) {
  const messages = {
    available: 'Smarter translation ready (also runs on this computer).',
    downloadable: 'Smarter translation: Chrome will download its AI model (a few GB) the first time you click on the player page.',
    downloading: 'Smarter translation: Chrome is downloading its AI model.',
    unavailable: 'Smarter translation is not available: this computer cannot run Chrome\'s on-device AI. Plain translation is used.',
  };
  let text = '';
  if (wanted) {
    let state = 'unavailable';
    try {
      state = await LanguageModel.availability({ expectedOutputs: [{ type: 'text', languages: ['en'] }] });
    } catch {}
    text = messages[state] || messages.unavailable;
  }
  $('smartStatus').textContent = text;
  $('smartStatus').hidden = !text;
}
