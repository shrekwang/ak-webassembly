import {AgenticKit, Playback, regions, supported, validateCredentials} from './sdk/agentic-kit.js';
import {parseDeck} from './deck.js';

const $ = id => document.getElementById(id);
const fields = document.querySelector('fieldset');
const progress = document.querySelector('progress');
let current;

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function clearKeys() {
  for (const id of ['device', 'secret', 'local']) $(id).value = '';
}

async function stop(message, error = false) {
  clearKeys();
  const run = current;
  if (!run) return;
  current = null;
  clearInterval(run.timer);
  run.slide?.playback?.stop();
  run.slide?.resume?.();
  run.context?.close();
  run.controller.abort();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('screen').replaceChildren();
  $('player').hidden = $('cancel').hidden = true;
  $('setup').hidden = false;
  status('Disconnecting...');
  const kit = await run.start?.catch(() => null);
  await kit?.close();
  fields.disabled = false;
  status(message, error);
}

$('drop').ondragover = event => event.preventDefault();
$('drop').ondrop = event => {
  event.preventDefault();
  if (!fields.disabled) $('deck').files = event.dataTransfer.files;
};

document.querySelector('form').onsubmit = async event => {
  event.preventDefault();
  if (fields.disabled) return;
  const credentials = {device_id: $('device').value, sec_key: $('secret').value,
    local_key: $('local').value, region: $('region').value};
  const file = $('deck').files[0];
  if ($('deck').files.length !== 1 || !/\.html?$/i.test(file.name) || file.size > 10 * 1024 * 1024) {
    return status('Choose one HTML file up to 10 MiB.', true);
  }
  try { validateCredentials(credentials).forEach(bytes => bytes.fill(0)); }
  catch (error) { return status(error.message, true); }
  const run = current = {controller: new AbortController()};
  fields.disabled = true;
  $('cancel').hidden = false;
  status('Reading slides...');
  try {
    // Unlock playback during the user gesture, before file I/O or SDK startup.
    run.context = new AudioContext({sampleRate: 16000});
    const [html] = await Promise.all([file.text(), run.context.resume()]);
    if (current !== run) return;
    run.deck = parseDeck(html, $('stay').valueAsNumber);
    status('Connecting to Agentic Kit...');
    run.start = AgenticKit.create({signal: run.controller.signal, onDisconnect: error => {
      if (current === run) stop(error.message, true);
    }});
    const kit = run.kit = await run.start;
    if (current !== run) return;
    const connecting = kit.iot.connect(credentials);
    credentials.device_id = credentials.sec_key = credentials.local_key = '';
    clearKeys();
    await connecting;
    if (current !== run) return;
    const session = await kit.iot.getSessionToken();
    if (current !== run) return;
    await kit.rtc.connect(session);
    if (current !== run) return;
    $('setup').hidden = true;
    $('player').hidden = false;
    progress.max = run.deck.length;
    show(run, 0);
    run.timer = setInterval(() => tick(run), 100);
  } catch (error) {
    if (current === run) stop(error.message, true);
  }
};

function state(message, error = false) {
  $('state').textContent = message;
  $('state').classList.toggle('error', error);
}

function show(run, index) {
  if (index === run.deck.length) return stop('Presentation finished.');
  const slide = run.slide = {index, ...run.deck[index]};
  const frame = document.createElement('iframe');
  frame.title = `Slide ${index + 1}`;
  frame.setAttribute('sandbox', '');
  frame.tabIndex = -1;
  frame.onload = () => {
    if (current !== run || run.slide !== slide || slide.started !== undefined) return;
    slide.started = performance.now();
    controls(slide);
    narrate(run, slide).catch(error => {
      if (current === run && run.slide === slide) stop(error.message, true);
    });
  };
  state('Loading slide...');
  $('elapsed').textContent = '';
  $('position').textContent = `${index + 1} / ${run.deck.length}`;
  progress.value = index + 1;
  controls(slide);
  frame.srcdoc = slide.srcdoc;
  $('screen').replaceChildren(frame);
}

function controls(slide) {
  const busy = slide.started === undefined || slide.changing;
  $('pause').disabled = !!busy || !!slide.failed;
  $('pause').textContent = slide.paused ? 'Resume' : 'Pause';
  $('previous').disabled = !!busy || !!slide.paused || !slide.index;
  $('next').disabled = $('replay').disabled = !!busy || !!slide.paused;
  $('next').textContent = slide.failed ? 'Skip' : 'Next';
  $('replay').textContent = slide.failed ? 'Retry' : 'Replay';
}

async function narrate(run, slide) {
  const rtc = run.kit.rtc;
  for (const message of slide.messages) {
    const playback = slide.playback = new Playback(run.context);
    state('Waiting for narration...');
    const buffer = [];
    let draining;
    async function drain() {
      while (buffer.length && !playback.stopped) {
        if (slide.paused) await slide.paused;
        else if (playback.backpressured) await new Promise(resolve => setTimeout(resolve, 20));
        else {
          playback.push(...buffer.shift());
          if ($('state').textContent !== 'Speaking') state('Speaking');
        }
      }
    }
    rtc.onAudio((packet, duration, format) => {
      if (current !== run || run.slide !== slide || playback.stopped) return;
      if (buffer.length >= 3000) return playback.stop('Audio buffer full.');
      // Keep incoming audio behind any paused or decoder-blocked packets.
      buffer.push([packet, duration, format]);
      if (buffer.length === 1) draining = drain();
    });
    slide.pending = rtc.sendText(message);
    await slide.pending;
    slide.pending = null;
    await draining;
    if (slide.paused) await slide.paused;
    if (current !== run || run.slide !== slide || slide.changing) return;
    await playback.finish();
    if (slide.paused) await slide.paused;
    if (current !== run || run.slide !== slide || slide.changing) return;
    if (playback.failed || !playback.completed) {
      slide.failed = true;
      controls(slide);
      return state(playback.failed || 'No audio returned. Check Agent TTS settings.', true);
    }
  }
  slide.done = true;
  state('Waiting for minimum stay...');
  tick(run);
}

function tick(run) {
  const slide = run.slide;
  if (slide.started === undefined || slide.paused || slide.failed || slide.changing) return;
  const seconds = (performance.now() - slide.started) / 1000;
  $('elapsed').textContent = `${Math.floor(seconds)}s / ${slide.seconds}s min`;
  if (slide.playback?.sources.size && run.context.state !== 'running') {
    slide.playback.stop('Playback blocked. Allow audio for this site.');
  }
  if (slide.done && seconds >= slide.seconds) show(run, slide.index + 1);
}

$('pause').onclick = async () => {
  const run = current, slide = run.slide;
  $('pause').disabled = true;
  try {
    if (!slide.paused) {
      slide.pausedAt = performance.now();
      slide.paused = new Promise(resolve => { slide.resume = resolve; });
      controls(slide);
      $('pause').disabled = true;
      state('Paused');
      await run.context.suspend();
    } else {
      await run.context.resume();
      if (current !== run) return;
      slide.started += performance.now() - slide.pausedAt;
      slide.paused = null;
      slide.resume();
      state(slide.done ? 'Waiting for minimum stay...' : slide.playback.sources.size ? 'Speaking' : 'Waiting for narration...');
    }
    if (current === run) controls(slide);
  } catch (error) {
    if (current === run) stop(error.message, true);
  }
};

async function move(offset) {
  const run = current, slide = run.slide;
  slide.changing = true;
  controls(slide);
  slide.playback?.stop();
  // RTC has one turn at a time and no per-turn cancel. Drain before reusing it.
  if (slide.pending) {
    state('Waiting for the current request to end...');
    try { await slide.pending; } catch { return; } // narrate handles connection failures
  }
  if (current === run) show(run, slide.index + offset);
}

$('previous').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('replay').onclick = () => move(0);
$('cancel').onclick = $('stop').onclick = () => stop('Presentation stopped.');
window.addEventListener('pagehide', $('stop').onclick);
$('fullscreen').hidden = !document.fullscreenEnabled;
$('fullscreen').onclick = () => {
  const change = document.fullscreenElement ? document.exitFullscreen() : $('player').requestFullscreen();
  change.catch(() => { $('fullscreen').hidden = true; });
};
document.onfullscreenchange = () => {
  $('fullscreen').textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
};
for (const region of regions) $('region').add(new Option(region));
fields.disabled = !supported() || !window.AudioContext;
if (fields.disabled) status('Use a current browser with isolated HTTPS or local HTTP on 127.0.0.1 and Web Audio.', true);
else status('Enable text-to-speech on your device agent before starting.');
