import {
  AgenticKit, supported, regions, encodeText, validateCredentials,
  Recording, Playback, encodeVoice,
} from './sdk/agentic-kit.js';

const $ = id => document.getElementById(id);
const fields = document.querySelector('fieldset');
const send = document.querySelector('#composer button');
let current, paddingChecked;
$('credentials').oninput = () => { paddingChecked = false; };

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}
function audioStatus(state = 'idle', message = 'Reply audio', detail = 'Waiting for a message.') {
  $('playback').dataset.state = state;
  if ($('audioState').textContent !== message) $('audioState').textContent = message;
  $('audioDetail').textContent = detail;
  $('silence').hidden = state !== 'playing' && state !== 'receiving';
}
function canSend(enabled) {
  $('message').disabled = send.disabled = $('record').disabled = !enabled;
  $('record').textContent = 'Record';
  $('record').classList.remove('recording');
  $('discard').hidden = $('silence').hidden = true;
  if (enabled) $('message').focus();
}
function clearFields() {
  paddingChecked = false;
  for (const id of ['device', 'secret', 'local']) $(id).value = '';
}
async function stop(error) {
  const attempt = current;
  current = null;
  clearFields();
  $('message').value = '';
  canSend(false);
  $('disconnect').hidden = true;
  if (attempt) {
    if (['waiting', 'receiving', 'playing'].includes($('playback').dataset.state)) {
      audioStatus('stopped', 'Playback stopped', 'Disconnected.');
    }
    status('Disconnecting...');
    $('clear').disabled = true;
    attempt.recording?.release();
    attempt.playback?.stop();
    attempt.context?.close();
    attempt.controller.abort();
    const kit = await attempt.start.catch(() => null);
    await kit?.close();
    $('clear').disabled = false;
  }
  if (current || $('clear').disabled) return;
  fields.disabled = !supported();
  if (fields.disabled) status('Use a current browser with cross-origin isolation over HTTPS or local HTTP on 127.0.0.1.', true);
  else status(error?.message ?? 'Disconnected. Connect to begin.', !!error);
}
function line(author, text) {
  const p = document.createElement('p');
  const label = document.createElement('b');
  label.textContent = author;
  p.append(label, text);
  $('log').append(p);
  $('log').scrollTop = $('log').scrollHeight;
  return p;
}

$('credentials').onsubmit = async event => {
  event.preventDefault();
  if (current || fields.disabled) return;
  const credentials = {device_id: $('device').value, sec_key: $('secret').value,
                       local_key: $('local').value, region: $('region').value};
  if (!paddingChecked) {
    const padded = [['device', 'devId'], ['local', 'localKey'], ['secret', 'secKey']]
      .find(([id]) => $(id).value !== $(id).value.trim());
    if (padded) {
      paddingChecked = true;
      $(padded[0]).focus();
      return status(`${padded[1]} has surrounding whitespace. Remove it or connect again to keep it.`, true);
    }
  }
  try { validateCredentials(credentials).forEach(bytes => bytes.fill(0)); }
  catch (error) { return status(error.message, true); }
  const attempt = current = {controller: new AbortController()};
  fields.disabled = true;
  $('disconnect').hidden = false;
  $('disconnect').textContent = 'Cancel';
  $('log').replaceChildren();
  audioStatus();
  status('Starting the SDK...');
  try {
    attempt.start = AgenticKit.create({
      signal: attempt.controller.signal,
      onDisconnect: error => { if (current === attempt) stop(error); },
    });
    const kit = attempt.kit = await attempt.start;
    if (current !== attempt) return kit.close();
    status('Initializing device...');
    const connecting = kit.iot.connect(credentials);
    credentials.device_id = credentials.sec_key = credentials.local_key = '';
    clearFields();
    await connecting;
    if (current !== attempt) return;
    status('Requesting Session token...');
    const session = await kit.iot.getSessionToken();
    if (current !== attempt) return;
    status('Opening secure RTC connection...');
    await kit.rtc.connect(session);
    if (current !== attempt) return;
    $('disconnect').textContent = 'Disconnect';
    status('Connected. Send a message.');
    canSend(true);
  } catch (error) {
    if (current === attempt) stop(error);
  }
};
$('composer').onsubmit = async event => {
  event.preventDefault();
  const text = $('message').value;
  if (send.disabled || !current || !text.trim()) return;
  try { encodeText(text); } catch (error) { return status(error.message, true); }
  $('message').value = '';
  sendTurn(current, text);
};

async function audioContext(attempt) {
  attempt.context ??= new AudioContext({sampleRate: 16000});
  return attempt.context.resume();
}

function discard(attempt, error) {
  attempt.recording.release();
  attempt.recording = null;
  canSend(true);
  status(error || 'Recording discarded.', !!error);
}
$('discard').onclick = () => discard(current);
$('record').onclick = async () => {
  const attempt = current;
  if (attempt.recording) {
    const recording = attempt.recording;
    recording.sending = true;
    $('record').disabled = true;
    if (recording.samples) return submitRecording(attempt, recording);
    recording.finish();
    return;
  }
  canSend(false);
  $('discard').hidden = false;
  status('Waiting for microphone access...');
  const recording = attempt.recording = new Recording();
  const active = () => current === attempt && attempt.recording === recording;
  const failed = () => {
    if (active()) discard(attempt, 'Microphone unavailable. Check your input device and browser.');
  };
  try {
    await audioContext(attempt);
    if (!active()) return;
    await recording.start(attempt.context, () => {
      if (!active()) return;
      if (recording.sending) return submitRecording(attempt, recording);
      $('record').classList.remove('recording');
      status('Recording stopped. Send or discard the clip.');
    }, failed);
    if (!active()) return;
    $('record').textContent = 'Send voice';
    $('record').disabled = false;
    $('record').classList.add('recording');
    status('Recording... Choose Send voice to stop and send.');
  } catch (error) {
    if (!active()) return;
    if (error.name === 'NotAllowedError') discard(attempt, 'Microphone permission denied. You can still type.');
    else failed();
  }
};

async function submitRecording(attempt, recording) {
  canSend(false);
  status('Encoding voice...');
  try {
    const packets = await encodeVoice(recording.samples);
    if (current !== attempt) return;
    attempt.recording = null;
    sendTurn(attempt, packets);
  } catch {
    if (current === attempt) discard(attempt, 'Could not encode the recording. Check browser Opus support.');
  }
}

async function sendTurn(attempt, message) {
  const voice = typeof message !== 'string';
  canSend(false);
  const sent = line(voice ? 'You (voice)' : 'You', voice ? 'Voice message' : message);
  attempt.kit.rtc.onTranscript(text => {
    if (current === attempt && voice) sent.lastChild.textContent = text;
  });
  let reply, format, timer, bytes = 0;
  const ready = audioContext(attempt);
  const playback = attempt.playback = new Playback(attempt.context);
  ready.catch(() => { playback.blocked = true; });
  audioStatus('waiting', 'Waiting for Tuya audio', '0 bytes');
  function progress() {
    if (current !== attempt) return;
    const info = format === 'Unsupported' ? 'Expected PCM 16 kHz or Opus.' : `${format} / ${bytes} bytes`;
    if (playback.failed) return audioStatus('error', playback.failed, info);
    if (playback.stopped) return audioStatus('stopped', 'Playback stopped', info);
    if (playback.sources.size && playback.context.state !== 'running') {
      playback.stop('Playback paused by browser. Allow audio for this site.');
      return audioStatus('error', playback.failed, info);
    }
    if (playback.sources.size && playback.elapsed > 0) {
      audioStatus('playing', 'Playing reply', `${playback.elapsed.toFixed(2)} s / ${info}`);
    } else audioStatus('receiving', 'Receiving Tuya audio', info);
  }
  $('silence').onclick = () => {
    playback.stop();
    clearInterval(timer);
    progress();
  };
  attempt.kit.rtc.onAudio((packet, duration, codec) => {
    if (current !== attempt || playback.stopped) return;
    format = codec === 'pcm' ? 'PCM 16 kHz' : codec === 'opus' ? 'Opus' : 'Unsupported';
    bytes += packet.length;
    playback.push(packet, duration, codec);
    if (!timer) {
      progress();
      timer = setInterval(progress, 100);
    }
  });
  attempt.kit.rtc.onText(chunk => {
    if (current !== attempt) return;
    reply ??= line('Agent', '');
    reply.append(chunk);
    $('log').scrollTop = $('log').scrollHeight;
  });
  status(voice ? 'Sending voice and waiting for reply...' : 'Waiting for reply...');
  try {
    if (voice) await attempt.kit.rtc.sendVoice(message);
    else await attempt.kit.rtc.sendText(message);
    if (current !== attempt) return;
    status(reply || format ? 'Connected.' : 'Turn ended without a reply.');
    await playback.finish();
    if (current !== attempt) return;
    if (!format) {
      audioStatus('error', 'No audio returned by Tuya', '0 bytes / Check Agent TTS settings.');
    } else if (playback.failed || !playback.completed) {
      progress();
    } else {
      audioStatus('complete', 'Playback complete', `${playback.duration.toFixed(2)} s / ${format} / ${bytes} bytes`);
    }
    canSend(true);
  } catch (error) {
    if (current === attempt) stop(error);
  } finally {
    clearInterval(timer);
  }
}
$('disconnect').onclick = () => stop();
$('clear').onclick = () => { $('log').replaceChildren(); audioStatus(); stop(); };
window.addEventListener('pagehide', $('clear').onclick);
for (const region of regions) $('region').add(new Option(region));
stop();
