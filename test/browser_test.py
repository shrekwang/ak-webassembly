"""Run with python3 -B browser_test.py BUILD/web [unittest options]."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from fixtures import ATOP, DEVICE, DNS, LOCAL, ROUTE, SECRET, WASM, Cloud


class BrowserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        folder = Path(tmp.name)
        cls.cloud = Cloud(folder)
        cls.addClassCleanup(cls.cloud.server_close)
        Thread(target=cls.cloud.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.cloud.shutdown)
        (folder / 'routes.json').write_text(json.dumps([ROUTE, dict(ROUTE, host=ROUTE['sni'])]))
        relay = subprocess.Popen([
            'node', '--import', WASM / 'test/loopback.mjs', WASM / 'relay/server.mjs', web,
            folder / 'valid.pem', folder / 'key.pem', folder / 'ca.pem', folder / 'routes.json',
        ], stdin=subprocess.PIPE, env=dict(os.environ, RELAY_PORT='8788',
                                          FIXTURE_PORT=str(cls.cloud.server_address[1])))
        cls.addClassCleanup(relay.stdin.close)
        cls.addClassCleanup(relay.wait, timeout=5)
        cls.addClassCleanup(relay.terminate)
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        if os.getenv('FIREFOX_EXECUTABLE'):
            cls.browser = pw.firefox.launch(executable_path=os.environ['FIREFOX_EXECUTABLE'])
        else:
            cls.browser = pw.chromium.launch(channel=os.getenv('CHROMIUM_CHANNEL'))
        cls.addClassCleanup(cls.browser.close)
        if relay.poll() is not None:
            raise RuntimeError('Cannot start test relay on port 8788')

    def setUp(self):
        self.cloud.reset()
        # Only Chromium's outer HTTPS/WSS certificate is self-signed. Wasm
        # must validate the independent upstream TLS connections itself.
        self.page = self.browser.new_page(ignore_https_errors=True)
        self.addCleanup(self.page.close)
        self.page.set_default_timeout(5000)
        # Run the real Web Audio clock and ended events without speaker output.
        self.page.add_init_script('''{
          const connect = AudioNode.prototype.connect;
          AudioBufferSourceNode.prototype.connect = function(destination) {
            const mute = this.context.createGain();
            mute.gain.value = 0;
            mute.connect(destination);
            return connect.call(this, mute);
          };
        }''')
        self.page.goto('https://127.0.0.1:8788/', wait_until='networkidle')
        self.status = self.page.locator('#status')
        self.reply = self.page.locator('#log p').last

    def tearDown(self):
        self.assertFalse(self.cloud.errors)

    def fill_credentials(self):
        for field, value in [('device', DEVICE), ('secret', SECRET), ('local', LOCAL)]:
            self.page.fill('#' + field, value)

    def connect(self, expected='Connected. Send a message.'):
        self.fill_credentials()
        self.page.click('#credentials button')
        expect(self.status).to_have_text(expected)
        for field in ['device', 'secret', 'local']:
            expect(self.page.locator('#' + field)).to_have_value('')
        if expected.startswith('Connected'):
            self.session = self.cloud.sessions.get(timeout=2)
            self.addCleanup(self.session.finished.set)
            return self.session

    def send(self, text):
        self.page.fill('#message', text)
        self.page.click('#composer button')
        self.session.expect_turn(text)

    def disconnect(self):
        self.page.click('#disconnect')
        expect(self.status).to_have_text('Disconnected. Connect to begin.')
        self.session.read(8)  # SessionClose, not a killed worker
        self.session.finished.set()

    def present(self, html, stay=0):
        self.page.goto('https://127.0.0.1:8788/presenter.html', wait_until='networkidle')
        self.page.set_input_files('#deck', dict(name='slides.html', mimeType='text/html', buffer=html.encode()))
        expect(self.page.locator('#prompt')).to_have_count(0)
        self.page.fill('#stay', str(stay))
        self.fill_credentials()
        self.page.click('#start')
        self.state = self.page.locator('#state')
        expect(self.state).to_have_text('Waiting for narration...')
        rtc = self.cloud.sessions.get(timeout=2)
        self.addCleanup(rtc.finished.set)
        return rtc

    def test_presenter_deck_extraction(self):
        rtc = self.present('''<section class="slide" hidden>Title<span hidden>Private</span>
            <aside class="notes">Outer <b class="notes">Inner</b></aside>
            <aside class="notes">Last</aside></section>''')
        frame = self.page.frame_locator('#screen iframe')
        expect(frame.locator('.slide')).to_be_visible()
        expect(frame.locator('span')).to_be_hidden()
        expect(frame.locator('.notes')).to_have_count(0)
        rtc.expect_turn('Outer Inner Last')
        self.page.click('#stop')
        expect(self.status).to_have_text('Presentation stopped.')

    def test_presenter_image_slide(self):
        rtc = self.present('<img class="slide" alt="Diagram" src="data:image/gif;base64,'
                           'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">')
        rtc.expect_turn('Diagram')
        expect(self.page.frame_locator('#screen iframe').locator('img')).to_be_visible()
        self.page.click('#stop')
        expect(self.status).to_have_text('Presentation stopped.')

    def test_presenter_playback_and_minimum_stay(self):
        # Control only the slide clock; Web Audio and the UI timer still run in real time.
        self.page.add_init_script('window.now = 0; performance.now = () => window.now;')
        rtc = self.present('<div class="slide" data-min-stay="0">One</div>'
                           '<div class="slide">Two</div>', stay=10)
        rtc.expect_turn('One')
        pcm = b'\x00\x40' + bytes(3198)
        rtc.sock.sendall(b''.join(rtc.audio(pcm) for _ in range(10)) + rtc.end())
        expect(self.state).to_have_text('Speaking')
        expect(self.page.locator('#elapsed')).to_have_text('0s / 0s min')
        expect(self.page.locator('#position')).to_have_text('1 / 2')
        expect(self.page.locator('#position')).to_have_text('2 / 2')
        rtc.expect_turn('Two')
        rtc.sock.sendall(rtc.audio(pcm) + rtc.end())
        expect(self.state).to_have_text('Waiting for minimum stay...')
        self.page.click('#pause')
        expect(self.state).to_have_text('Paused')
        self.page.evaluate('window.now = 20000')
        self.page.click('#pause')
        expect(self.state).to_have_text('Waiting for minimum stay...')
        self.page.evaluate('window.now = 29000')
        expect(self.page.locator('#elapsed')).to_have_text('9s / 10s min')
        expect(self.page.locator('#player')).to_be_visible()
        self.page.evaluate('window.now = 30000')
        expect(self.status).to_have_text('Presentation finished.')
        rtc.read(8)

    def test_presenter_resume_opus_backlog(self):
        self.page.add_init_script('''{
          window.received = window.scheduled = 0;
          window.Worker = class extends Worker {
            constructor(...args) {
              super(...args);
              this.addEventListener('message', ({data}) => { if (data.audio) received++; });
            }
          };
          // Decode real packets but play concurrently to stay within the RTC fixture deadline.
          const start = AudioBufferSourceNode.prototype.start;
          AudioBufferSourceNode.prototype.start = function() {
            scheduled++;
            start.call(this);
          };
        }''')
        rtc = self.present('<div class="slide">Long reply</div>')
        rtc.expect_turn('Long reply')
        self.page.click('#pause')
        expect(self.state).to_have_text('Paused')
        packet = bytes(self.page.evaluate('''async () => {
          const {encodeVoice} = await import('/sdk/agentic-kit.js');
          const encoded = await encodeVoice(new Float32Array(640).fill(.25));
          return [...encoded.slice(0, 80)];
        }'''))
        rtc.sock.sendall(b''.join(rtc.audio(packet * 60, b'111 1 16 16000 0 16000 40 80')
                                  for _ in range(10)) + rtc.end())
        self.page.wait_for_function('received === 600')
        self.assertEqual(self.page.evaluate('scheduled'), 0)
        self.page.click('#pause')
        expect(self.status).to_have_text('Presentation finished.')
        self.assertEqual(self.page.evaluate('scheduled'), 600)

    def test_presenter_pending_navigation_and_missing_audio(self):
        rtc = self.present('<div class="slide">One</div><div class="slide">Two</div>')
        rtc.expect_turn('One')
        self.page.click('#next')
        expect(self.state).to_have_text('Waiting for the current request to end...')
        expect(self.page.locator('#next')).to_be_disabled()
        expect(self.page.locator('#position')).to_have_text('1 / 2')
        rtc.sock.sendall(rtc.audio(b'\x00\x40' + bytes(1278)) + rtc.end())
        second = 'Two'
        rtc.expect_turn(second)
        rtc.sock.sendall(rtc.text(b'No TTS') + rtc.end())
        expect(self.state).to_contain_text('No audio returned')
        expect(self.page.locator('#replay')).to_have_text('Retry')
        self.page.click('#replay')
        rtc.expect_turn(second)
        rtc.sock.sendall(rtc.end())
        expect(self.page.locator('#next')).to_have_text('Skip')
        self.page.click('#next')
        expect(self.status).to_have_text('Presentation finished.')

    def test_dev_loopback(self):
        origin = 'http://127.0.0.1:8789'
        relay = subprocess.Popen(['node', WASM / 'relay/server.mjs', '--dev', web],
                                 env=dict(os.environ, RELAY_PORT='8789'), stdout=subprocess.PIPE, text=True)
        self.addCleanup(relay.stdout.close)
        self.addCleanup(relay.wait, timeout=5)
        self.addCleanup(relay.terminate)
        self.assertIn(origin, relay.stdout.readline())
        self.page.goto(origin, wait_until='networkidle')
        expect(self.page.locator('#credentials button')).to_be_enabled()
        self.page.evaluate('''async () => {
          const {AgenticKit} = await import('/sdk/agentic-kit.js');
          const kit = await AgenticKit.create();
          await kit.close();
          await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://${location.host}/tcp`);
            ws.onerror = () => reject(new Error('Local WebSocket failed'));
            ws.onopen = () => { ws.close(); resolve(); };
          });
        }''')
        self.assertEqual(self.page.request.get(origin, headers={'Origin': 'http://other.test'}).status, 404)

    def test_manual_credentials(self):
        expect(self.page.locator('#credentials input[type=file]')).to_have_count(0)
        # A manual submission must work when the approved route comes second.
        self.cloud.response = 'alternate'
        self.page.fill('#device', DEVICE)
        self.page.fill('#local', ' ' + LOCAL)
        self.page.fill('#secret', SECRET)
        self.page.click('#credentials button')
        expect(self.status).to_contain_text('localKey')
        expect(self.page.locator('#local')).to_have_value(' ' + LOCAL)
        self.page.fill('#local', LOCAL)
        self.page.press('#secret', 'Enter')
        expect(self.status).to_have_text('Connected. Send a message.')
        self.session = self.cloud.sessions.get(timeout=2)
        self.addCleanup(self.session.finished.set)
        self.disconnect()

    def test_certificate_verification(self):
        for name, mode in [(ATOP, 'untrusted'), (ATOP, 'expired'), ('rtc.test', 'mismatch')]:
            with self.subTest(name=name, mode=mode):
                self.cloud.mode = {name: mode}
                self.cloud.names.clear()
                self.connect('Token request failed. Check the credentials, region and relay.'
                             if name == ATOP else 'Could not open the secure RTC connection.')
                self.assertEqual(self.cloud.names[-1], name)
                self.assertTrue(self.cloud.sessions.empty())

    def test_token_errors_and_route_rejection(self):
        for mode in ['reject', 'malformed', 'route']:
            self.cloud.response = mode
            self.connect({'reject': 'Device rejected (GATEWAY_NOT_EXISTS).',
                          'malformed': 'Invalid Session token.',
                          'route': 'Credentials accepted. The RTC server is not on the relay allowlist.'}[mode])
        self.assertEqual(self.cloud.names, [DNS, ATOP] * 3)
        # Bypass the worker to exercise the relay's own allowlist too.
        code = self.page.evaluate('''route => new Promise(resolve => {
          const ws = new WebSocket(`wss://${location.host}/tcp`);
          ws.onopen = () => ws.send(JSON.stringify(route));
          ws.onmessage = e => resolve(e.data);
          ws.onclose = e => resolve(e.code);
        })''', dict(ROUTE, port=9444))
        self.assertEqual(code, 1006)

    def test_rotated_rtc_ip_uses_approved_dns(self):
        self.cloud.response = 'rotated'
        rtc = self.connect()
        self.assertEqual(self.cloud.names, [DNS, ATOP, 'rtc.test'])
        self.send('hello')
        rtc.sock.sendall(rtc.text(b'OK') + rtc.end())
        expect(self.reply).to_have_text('AgentOK')
        self.disconnect()

    def test_unlisted_rtc_name(self):
        self.cloud.response = 'unlisted'
        self.connect('Credentials accepted. The RTC server is not on the relay allowlist. rtc-ai1-99.tuyacn.com:9443')
        self.assertEqual(self.cloud.names, [DNS, ATOP])

    def test_signed_token_and_streamed_turns(self):
        rtc = self.connect()
        self.assertEqual(self.cloud.names, [DNS, ATOP, 'rtc.test'])
        self.send('first')
        rtc.sock.sendall(rtc.text(b'{"bizType":"SKILL","data":{"code":"demo"}}'))
        # Split both the envelope and a UTF-8 code point across TEXT Packets.
        data = (rtc.text(b'{"biz', 1) + rtc.text(b'Type":"NLG","data":{"content":"hi \xe2', 2)
                + rtc.text(b'\x98\x83"}}', 3))
        rtc.sock.sendall(data[:3])
        rtc.sock.sendall(data[3:])
        expect(self.reply).to_have_text('Agenthi \u2603')
        expect(self.page.locator('#message')).to_be_disabled()
        rtc.sock.sendall(rtc.text(b'{"bizType":"NLG","data":{"content":"!"}}') + rtc.end())
        expect(self.reply).to_have_text('Agenthi \u2603!')
        self.send('second')
        rtc.sock.sendall(rtc.text(b'plain ', 1))
        expect(self.reply).to_have_text('Agentplain')
        rtc.sock.sendall(rtc.text(b'<b>text</b>', 3) + rtc.end())
        expect(self.reply).to_have_text('Agentplain <b>text</b>')
        self.disconnect()

    def test_text_reply_audio_status(self):
        rtc = self.connect()
        audio = self.page.locator('#audioStatus')
        self.send('text only')
        expect(audio).to_contain_text('Waiting for Tuya')
        rtc.sock.sendall(rtc.text(b'OK') + rtc.end())
        expect(self.status).to_have_text('Connected.')
        expect(audio).to_contain_text('No audio returned by Tuya')
        expect(audio).to_contain_text('0 bytes')
        self.send('play')
        rtc.sock.sendall(rtc.text(b'Reply') + rtc.audio(b'\x00\x40' + bytes(1279)) +
                         rtc.audio(bytes(1279), None) + rtc.end())
        expect(audio).to_contain_text('Playback complete')
        expect(audio).to_contain_text('0.08 s')
        expect(audio).to_contain_text('2560 bytes')
        self.send('silent')
        rtc.sock.sendall(rtc.audio(bytes(1280)) + rtc.end())
        expect(audio).to_contain_text('silent')
        self.send('unsupported')
        rtc.sock.sendall(rtc.audio(bytes(80), b'101 1 16 8000') + rtc.end())
        expect(audio).to_contain_text('Unsupported audio')
        expect(audio).not_to_contain_text('0 bytes')
        expect(self.page.locator('#message')).to_be_enabled()
        self.disconnect()
        self.page.click('#clear')
        expect(audio).to_contain_text('Waiting for a message.')

    def test_playback_progress(self):
        rtc = self.connect()
        audio = self.page.locator('#audioStatus')
        pcm = b'\x00\x40' + bytes(3198)
        for interrupt in (False, True):
            self.send('play')
            rtc.sock.sendall(rtc.audio(pcm) + b''.join(rtc.audio(pcm, None) for _ in range(19)) + rtc.end())
            expect(self.status).to_have_text('Connected.')
            expect(audio).to_contain_text('Playing reply')
            expect(audio).to_contain_text('64000 bytes')
            self.page.wait_for_function('parseFloat(document.querySelector("#audioDetail").textContent) > 0.25')
            expect(self.page.locator('#silence')).to_be_visible()
            if interrupt:
                self.page.click('#silence')
                expect(audio).to_contain_text('Playback stopped')
            else:
                expect(audio).to_contain_text('Playback complete')
                expect(audio).to_contain_text('2.00 s')
            expect(self.page.locator('#silence')).to_be_hidden()
            expect(self.page.locator('#message')).to_be_enabled()
        self.disconnect()

    def record_silence(self):
        self.page.evaluate('''() => {
          navigator.mediaDevices.getUserMedia = async () => {
            window.silent ??= new AudioContext();
            window.input = silent.createMediaStreamDestination().stream;
            return input;
          };
        }''')
        self.page.click('#record')
        expect(self.page.locator('#record')).to_have_text('Send voice')
        expect(self.page.locator('#message')).to_be_disabled()
        self.page.wait_for_timeout(300)

    def test_voice_and_playback(self):
        rtc = self.connect()
        self.page.evaluate('''() => {
          window.starts = [];
          window.AudioDecoder = undefined;
          const start = AudioBufferSourceNode.prototype.start;
          AudioBufferSourceNode.prototype.start = function(when) {
            starts.push([when, this.buffer.getChannelData(0)[0]]);
            start.call(this, when);
          };
        }''')
        for turn in range(2):
            self.record_silence()
            self.page.click('#record')
            rtc.expect_voice()
            self.assertEqual(self.page.evaluate('input.getTracks()[0].readyState'), 'ended')
            rtc.sock.sendall(rtc.text(b'{"bizType":"ASR","eof":0,"data":{"text":"hi"}}') +
                             rtc.text(b'{"bizType":"ASR","eof":1,"data":{"text":"hi there"}}'))
            expect(self.reply).to_have_text('You (voice)hi there')
            pcm = b'\x00\x40' + bytes(1278)
            rtc.sock.sendall(rtc.audio(pcm + pcm[:1]) + rtc.audio(pcm[1:]) +
                             rtc.text(b'{"bizType":"NLG","data":{"content":"answer"}}') + rtc.end())
            expect(self.reply).to_have_text('Agentanswer')
            expect(self.page.locator('#message')).to_be_enabled()
            expect(self.page.locator('#audioStatus')).to_contain_text('Playback complete')
            starts = self.page.evaluate('starts')
            self.assertEqual(len(starts), (turn + 1) * 2)
            self.assertAlmostEqual(starts[-1][0] - starts[-2][0], .04)
            self.assertEqual(starts[-1][1], .5)
            self.send('text')
            rtc.sock.sendall(rtc.text(b'OK') + rtc.end())
            expect(self.reply).to_have_text('AgentOK')
        self.disconnect()

    def test_voice_denied_discard_disconnect(self):
        rtc = self.connect()
        self.page.evaluate('''() => {
          navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('', 'NotAllowedError'); };
        }''')
        self.page.click('#record')
        expect(self.status).to_contain_text('Microphone permission denied')
        expect(self.page.locator('#message')).to_be_enabled()
        self.record_silence()
        self.page.click('#discard')
        self.assertEqual(self.page.evaluate('input.getTracks()[0].readyState'), 'ended')
        self.send('still here')
        rtc.sock.sendall(rtc.text(b'OK') + rtc.end())
        self.record_silence()
        self.disconnect()
        self.assertEqual(self.page.evaluate('input.getTracks()[0].readyState'), 'ended')

    def test_cancel_upload(self):
        rtc = self.connect()
        self.record_silence()
        self.page.click('#record')
        rtc.read(35)
        rtc.read(31)
        self.page.click('#disconnect')
        expect(self.status).to_have_text('Disconnected. Connect to begin.')
        self.assertEqual(self.page.evaluate('input.getTracks()[0].readyState'), 'ended')

    def test_stop_playback(self):
        rtc = self.connect()
        self.record_silence()
        self.page.click('#record')
        packets = rtc.expect_voice()
        rtc.sock.sendall(rtc.audio(packets[0] * 60, b'111 1 16 16000 0 16000 40 80'))
        self.page.click('#silence')
        rtc.sock.sendall(rtc.audio(bytes(1280)) + rtc.end())
        expect(self.status).to_have_text('Connected.')
        expect(self.page.locator('#audioStatus')).to_contain_text('Playback stopped')
        expect(self.page.locator('#message')).to_be_enabled(timeout=1500)
        expect(self.page.locator('#silence')).to_be_hidden()
        self.disconnect()

    def test_oversized_envelope_is_not_rendered(self):
        rtc = self.connect()
        self.send('large')
        rtc.sock.sendall(rtc.text(b'{"bizType":"NLG","data":{"content":"', 1))
        for _ in range(8):
            rtc.sock.sendall(rtc.text(b'x' * 8192, 2))
        expect(self.status).to_have_text('The connection closed unexpectedly.')
        expect(self.page.locator('#log p')).to_have_count(1)

    def test_disconnect_drop_and_reconnect(self):
        rtc = self.connect()
        self.send('cancel')
        rtc.sock.sendall(rtc.text(b'partial', 1))
        expect(self.reply).to_have_text('Agentpartial')
        self.disconnect()
        rtc = self.connect()
        self.send('drop')
        rtc.finished.set()
        expect(self.status).to_have_text('The connection closed unexpectedly.')
        rtc = self.connect()
        self.assertEqual(len(set(self.cloud.tokens)), 3)
        self.send('fresh')
        rtc.sock.sendall(rtc.text(b'reconnected') + rtc.end())
        expect(self.reply).to_have_text('Agentreconnected')
        self.disconnect()

    def test_cancel_blocked_send(self):
        self.page.evaluate('''() => {
          window.Worker = class extends Worker {
            constructor(...args) {
              super(...args);
              this.addEventListener('message', ({data}) => {
                if (data.blocked) window.blocked = true;
                if (data.closed) window.ownerClosed = true;
              });
            }
          };
        }''')
        self.connect()
        owner = next(w for w in self.page.workers if w.url.endswith('/sdk.worker.js'))
        # Simulate a full TX ring at the PAL boundary inside the real Wasm send.
        owner.evaluate('''async () => {
          const {Queues, OPEN} = await import(new URL('./transport.js', location.href).href);
          const full = new Queues();
          full.change(OPEN);
          const bytes = new Uint8Array(16384);
          while (full.wait(2, bytes, 0, transport.cancelled) > 0) {}
          const io = transport.io.bind(transport);
          transport.io = (id, events, view, ms) => {
            if (events !== 2) return io(id, events, view, ms);
            postMessage({blocked: true});
            return full.wait(events, view, ms, transport.cancelled);
          };
        }''')
        self.page.fill('#message', 'blocked')
        self.page.click('#composer button')
        self.page.wait_for_function('window.blocked')
        self.page.click('#disconnect')
        expect(self.status).to_have_text('Disconnected. Connect to begin.')
        self.assertTrue(self.page.evaluate('window.ownerClosed'))


if __name__ == '__main__':
    web = Path(sys.argv.pop(1)).resolve()
    unittest.main(verbosity=2)
