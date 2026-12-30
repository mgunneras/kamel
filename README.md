# Kamel

Chrome extension that translates Swedish subtitles to English on [TV4 Play](https://www.tv4play.se) and [SVT Play](https://www.svtplay.se).

It uses Chrome's built-in on-device translator, so nothing is sent to a server, and it translates each line before it is shown, so there is no delay.

## Install

Needs desktop Chrome 138 or newer.

1. Download or clone this repo.
2. Open `chrome://extensions` and turn on Developer mode.
3. Click "Load unpacked" and pick the folder.
4. Open a programme on TV4 Play or SVT Play and turn on Swedish subtitles in the player. On SVT Play, pick "Svenska (allt tal)"; plain "Svenska" only has lines for speech that is not in Swedish.

The first time, Chrome may need to download its Swedish language pack. Click the page once to let it start.

## Use

- Press `T` on the player page to switch between English and the original.
- A 🐫 badge appears in the corner for a few seconds when translation is on and working.
- Click the extension icon for settings: on/off, show Swedish too, smarter translation, text size, background.

<img src="settings.png" alt="The settings pane: translate on/off, show Swedish too, text size and background sliders" width="281">

## Smarter translation

The built-in translator works one line at a time, so idioms and slang often come out word for word ("There is no cow on the ice"). Turn on "Smarter translation" in the settings and each line is also rewritten by Chrome's on-device language model (Gemini Nano), which is given the lines around it and asked for what an English speaker would actually say ("Fancy a coffee later?" rather than "Are we going to have a coffee later, right?").

- It still runs on your computer; nothing is sent to a server.
- It works a few lines ahead of playback. The plain translation is shown until the smarter one is ready, for example right after you start a programme or skip ahead.
- It needs a computer that can run Chrome's on-device model (roughly 16 GB of memory and 22 GB of free disk), and Chrome downloads the model the first time. The settings pane says whether it is available. If it is not, you get the plain translation.
- The model works as an editor: it keeps the plain translation unless that is wrong or unnatural, and it is told not to add slang or change the meaning. If it still turns a sentence into its opposite ("I know" into "I don't know"), the plain translation is shown instead.
- It is a small model. Most lines read more naturally, but it can still get an idiom wrong.

### Testing it

`test/` has a page that runs the smarter pass over about 200 Swedish test sentences (`test/sentences.js`) and flags lines that gained slang, changed between negated and not negated, or kept a word-for-word mistake. Run `python3 -m http.server` in this folder and open `http://localhost:8000/test/` in Chrome; it takes a few minutes. Add `?fake=1` to test only the negation check, with scripted answers instead of the model.
