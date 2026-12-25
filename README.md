# ak-webassembly

A browser SDK built from [Tuya Agentic Kit](https://github.com/tuya/agentic-kit)
with separate text/voice chat and [AI Presentation Player](#ai-presentation-player)
demos. No sibling checkout is needed.

**[Live demo on Cloudflare Pages](https://ak-webassembly.pages.dev/)**

- `sdk/`: JavaScript API, workers, audio helpers and browser-specific C bindings.
- `demo/`: HTML, CSS and UI logic. Imports only the public SDK entry point.
- `relay/` and `cloudflare/`: local and hosted HTTPS/WSS servers for the demo.
- `test/`: Chromium integration tests with local TLS peers.

Use an **already activated device** to chat with its product's default Agent.
The browser runs the C IoT and RTC clients in a Wasm worker. It signs the ATOP
request, obtains a Session token and opens RTC without a backend token service.
It supports text, microphone messages and playback of Tuya's TTS replies.
There is no Activation, binding, reset or MQTT connection.

Browsers cannot open the SDK's TCP streams directly. Either a local Node server
or a Cloudflare Worker serves this page and relays one WebSocket per upstream TCP
connection (HTTPS/WSS, or loopback HTTP/WS with `npm run dev`).
A separate tunnel worker handles WebSockets while the SDK or its RTC receive
pthread waits. Only routing metadata and bounded byte queues are shared with
the tunnel, not Wasm memory. The relay terminates WSS, **not** the inner TLS
sessions between mbedTLS and the cloud.

## Build

Use Git, Node.js 22+, npm, CMake 3.20+, Perl, Python 3 and an activated
[Emscripten SDK](https://emscripten.org/docs/getting_started/downloads.html)
4.0.21. The worker integration depends on that version's ES module and pthread
pool layout. From this repository's root:

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install jsonschema jinja2
npm run setup
npm run build
```

`setup` runs `sh fetch-sdk.sh` to clone `tuya/agentic-kit` into
`deps/agentic-kit` at a pinned revision, initializes only the required submodules,
and installs the local relay dependencies. Subsequent builds use local sources.
To build without the demo or relay, run `sh fetch-sdk.sh` then `npm run build:sdk`.
SDK logging is compiled out. Do not enable packet or ATOP logging with device credentials.

## Local development (AY)

After building, run `npm run dev` and open **http://127.0.0.1:8443/** (not
`localhost`). No local certificate or environment variables are needed. Use a
trusted machine: the HTTP/WS connection is loopback-only and unauthenticated.
The demo connects to the real cloud, not a mock. Wasm still verifies cloud TLS
using the same four CA roots and AY RTC allowlist as the Cloudflare demo.
Review `relay/roots.mjs` and `cloudflare/tunnel.mjs` before entering device keys.
For custom routes or local HTTPS, see [Run locally](#run-locally).

## AI Presentation Player

After building and starting the relay, open `/presenter.html` (for development,
[http://127.0.0.1:8443/presenter.html](http://127.0.0.1:8443/presenter.html)).
Choose a trusted, self-contained UTF-8 HTML file up to 10 MiB, such as
[`demo/sample-slides.html`](demo/sample-slides.html). Set the minimum stay
(default 10 seconds), enter the activated device's
credentials and region, and select **Start presentation**. Enable TTS for text
requests on the product's agent and allow audio playback in the browser.

```html
<section class="slide" data-min-stay="15">
  <h1>System architecture</h1>
  <p>Device, cloud and speaker</p>
  <aside class="notes">Explain the round trip from device to cloud and back.</aside>
</section>
```

Each non-nested `.slide` is displayed by itself in document order in a
sandboxed frame. Design slides to fit the viewport using embedded styles,
inline SVG or data URL images. Scripts, external resources and framework-driven
navigation are not supported. The HTML file stays local. The player sends only
nonempty `.notes` text to the agent, which controls narration
through its server-side system prompt. Notes are not displayed. Without notes
the player sends the slide's text and image alt descriptions; CSS-hidden text
can be included. Do not put secrets in the deck.
Long text is split into consecutive requests of at most 4096 UTF-8 bytes each.

Automatic advance waits for actual audio playback to finish and the slide's
minimum stay to elapse. `data-min-stay` overrides the default (0-3600 seconds).
**Pause** suspends playback and the timer, not an in-flight request. Manual
navigation stops playback and waits for any pending turn before sending another.
Missing or unplayable audio offers **Retry** or **Skip**. A connection failure
ends the session; start again with credentials. **Stop** closes the session.

## Use in another app

`build/sdk/` is the complete browser component. `npm run build` also builds
`build/demo/` with an identical copy under `sdk/`. Run `npm pack` after building
to distribute just the SDK, package metadata, license and README.

Copy `build/sdk/` (or the installed package's `build/sdk/`) into your site's
static assets. Keep all files together, including the workers, worklet,
`browser.mjs` and `browser.wasm`. Import `agentic-kit.js` as a native ES module
(see [JavaScript API](#javascript-api)); no demo DOM or UI code is required.
Serve `.wasm` as `application/wasm` and `.mjs`/`.js` as JavaScript.

The SDK directory may be renamed. The host must still serve `/roots.pem`,
`/routes.json` and the `/tcp` WebSocket bridge at the same HTTPS origin, with
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`. The included servers allowlist
only the demo's files; adapt `relay/policy.mjs` for your own site's assets.
A static file server alone cannot provide the TCP bridge.

## Browser tests

After building, use Node.js 22+ and the same Python environment as CMake:

```sh
python3 -m pip install playwright cryptography pycryptodome
python3 -m playwright install chromium --only-shell
npm test
```

Leave ports 8788 (HTTPS) and 8789 (dev HTTP) free. The suite starts the relay and Chromium with temporary
certificates and synthetic credentials. A test-only Node preload redirects
upstream connections to local TLS peers. It exercises certificate and route
rejection, ATOP signing, RTC streaming, cancellation and reconnect without a
cloud account. The browser context accepts the temporary outer certificate;
inner TLS verification in Wasm stays enabled.

## Deploy with Cloudflare Workers + Static Assets

This alternative to the local server needs Node.js 24 only for building and
publishing. After the Wasm build, run in `cloudflare/`:

```sh
npm ci
npm run build
npm test
npx cf deploy --prebuilt --dry-run
```

Use `npx cf auth whoami` to check your Cloudflare CLI login (`npx cf auth login`
if needed). Check the target account and `npx cf workers list` before first
publish. Do not overwrite an unrelated `tuya-ai-chat` Worker.

Publish the tested build with `npx cf deploy --prebuilt`. Open the returned
`https://tuya-ai-chat.<your-subdomain>.workers.dev/` URL in a private window.
The page is **public**: no website login, local server or localhost certificate
is needed. Each visitor supplies their own activated device credentials in the
browser. Never deploy a device table or keys. Only use a trusted deployment:
the hosting account controls the JavaScript and trust anchors your browser receives.

`/tcp` accepts only same-origin WebSocket upgrades to approved destinations.
Non-browser clients can supply their own Origin header, so this check is not
user authentication. Monitor Worker usage even if the site has few visitors.

The packager stages only the browser files and four public CAs from Node's
built-in roots (`cloudflare/stage.mjs`). Review the exact AY RTC tuples in
`cloudflare/tunnel.mjs` before deploying. These also supply `/routes.json`.
If Tuya rotates endpoints, verify replacements independently before updating
and redeploying. Cloudflare opens raw TCP with the SDK's TLS inside; it blocks
some destinations, including Cloudflare IPs. The eight-tunnel limit applies
per Worker isolate, not across the account.

## Configure local trust and routing

For `npm start` (HTTPS/WSS), supply four files outside the web directory and
repository. Unlike `npm run dev`, this command has no default cloud roots or RTC
destinations. Confirm both with your service operator before using device credentials.

- `CERT` and `KEY`: PEM server certificate (including its chain if needed) and
  matching private key for the **local** HTTPS/WSS server. Use a certificate
  trusted by this browser with `127.0.0.1` as an IP subject alternative name.
  Do not bypass certificate warnings.
- `ROOTS`: reviewed **cloud** CA certificates for IoT DNS, ATOP and RTC,
  concatenated PEM only, up to 64 KiB. Wasm uses these instead of the browser's
  trust store and checks chain, validity dates and hostname. Keep the system
  clock synchronized. Never include private keys here.
- `RTC_ROUTES`: nonempty JSON array. Each object has `host` (lowercase DNS
  name or public IPv4 string), `port` (integer 1-65535) and `sni` (lowercase DNS
  name on the RTC certificate). Approve each tuple independently of any token.
  There are no wildcards or CIDR expansions: each literal IP grants just one
  `/32`. The client uses the first approved pair of `hosts` and `domains`
  entries at the same index in `connect_conf`, matching `ecc_tls_port` (or
  `tcpport` if absent) in the same tuple. The TCP host need not be the TLS name.
  If the Session supplies a new IPv4 address, the client can instead use an
  explicitly listed DNS route with `host` equal to `sni` and the same port.
  The relay resolves that name, never the unlisted IP. IP-only policies still
  require exact matches. Both the worker and relay enforce the policy.

The relay serves the CA bundle and route list to the worker, so neither file
may contain secrets. It separately permits `h1.iot-dns.com` and the SDK's
production regional ATOP hosts listed in `relay/policy.mjs`, only on port 443.
Discovery can run even though MQTT is off. If discovery is unavailable, the SDK
can use its regional fallback. Unlisted destinations are rejected, including
unapproved discovery results. DNS names are resolved to IPv4; the relay checks
for private and reserved addresses before dialing the checked IP directly.

## Run locally

Use Node.js 22+ and npm. With `CERT`, `KEY`, `ROOTS` and `RTC_ROUTES` set to
file paths in your shell, run from the repository root:

```sh
npm start
```

Open **https://127.0.0.1:8443/** in a recent Chromium browser or Firefox.
If that port is occupied, set `RELAY_PORT=8444` when starting Node and use
**https://127.0.0.1:8444/** instead. Use the exact origin, not `localhost`,
`file:` or a static server. The page requires a secure context (HTTPS or loopback HTTP),
Web Crypto, cross-origin isolation (COOP/COEP), shared Wasm memory, module
workers, `SharedArrayBuffer`, `Atomics.waitAsync` and `String.prototype.isWellFormed`.
Restart the server after changing assets or policy: it loads
these files at startup.

Enter `device_id` (1-31 UTF-8 bytes), `sec_key` and `local_key` (16-31 UTF-8
bytes each). Use the original values, including punctuation; embedded NULs and
oversized values are rejected. Select the device's production region
(default `AY`) and press **Connect**. A successful token request authenticates with the
secret key, not the local key. An incorrect local key can still break RTC.

Send one message at a time (up to 4096 UTF-8 bytes). **Cancel** stops setup;
**Disconnect** closes the Session, including during a reply. **Clear credentials**
also clears the transcript. Reconnect explicitly after a failure to get a new
Session. The example never retries a message automatically.

## Voice messages

Recording requires WebCodecs with an Opus encoder, Web Audio and microphone
permission. On Firefox, allow audio playback for this site and unmute the tab.
The automated browser suite targets Chromium; Firefox playback is not verified.
Press **Record**, allow the microphone and wait for the recording indicator.
**Send voice** stops recording and sends the clip to Tuya. **Discard** releases
it without uploading. At 20 seconds capture stops automatically and waits for
your choice. Upload takes about as long as the recording. Leaving the page or
disconnecting stops capture and playback; it cannot recall audio already sent.

The browser requests 16 kHz mono PCM from Tuya and plays it through Web Audio,
without a WebCodecs decoder or local speech synthesis. If the server sends
Opus instead, playback requires a WebCodecs Opus decoder.
**Stop playback** silences the rest of that reply. The strip above the message
field shows the last reply's audio state independently of the connection.
**No audio returned by Tuya** means the turn ended without audio data. If
this happens for both typed and recognized voice messages, check **Configure
Audio** on the product's device-side Agent and whether its workflow outputs TTS.
**Playback complete** means the browser finished rendering the buffers, not
that the tab was unmuted or the correct speaker was selected. Text chat also
works without microphone permission.

## JavaScript API

`demo/chat.js` uses the same-origin module below. Supply the credentials at
runtime, never as source literals. `iot.connect()` initializes the client;
it does not connect MQTT. The Session handle is opaque, single-use and local
to this kit. `sendText()` and `sendVoice(packets)` complete on `TAI_EVT_END`,
not on the first chunk. Supply a `Uint8Array` of concatenated raw Opus packets
(16 kHz mono, 16 kbit/s CBR, 40 ms / 80 bytes each), not a WebM or Ogg file.
`rtc.onTranscript(text => ...)` receives final nonempty ASR transcripts.
`rtc.onAudio((bytes, durationMs, format) => ...)` receives copied `pcm` chunks
(signed 16-bit little-endian), `opus` packets or an empty `unsupported` notice.
Duration can be zero. The entry point also exports `Recording`, `encodeVoice`
and `Playback` for browser audio, plus `supported`, `regions`, `parseDeviceTable`,
`validateCredentials` and `encodeText` for form validation. See `demo/chat.js`
for a multi-turn session with microphone input and playback.

```js
import {AgenticKit} from './sdk/agentic-kit.js';

export async function sendMessage(credentials, message, onText, signal) {
  const kit = await AgenticKit.create({signal});
  try {
    kit.rtc.onText(onText);
    await kit.iot.connect(credentials); // {device_id, sec_key, local_key, region}
    const session = await kit.iot.getSessionToken();
    await kit.rtc.connect(session);
    await kit.rtc.sendText(message);
  } finally {
    await kit.close();
  }
}
```

`signal` (an `AbortSignal`) and `onDisconnect` (an idle disconnect callback)
are optional. One kit can be active per tab. Pending operations reject on
failure or cancellation and have a 60-second deadline. Close before creating
a fresh kit.

## Security boundary

Only use a trusted browser, local machine and build. The local relay checks Host and
WebSocket Origin, limits connections and idle time, and does not log payloads.
It sees routing and traffic metadata. It also serves the code and trust bundle,
so a compromised local server can change what the browser runs. Loopback and
Origin checks are not user authentication. Do not expose or reverse proxy this
server to a network.

The form clears after handoff. The example uses no persistent storage or
analytics. Wasm is not a secret vault: JavaScript strings, browser extensions,
password managers and developer tools are outside the SDK's control. Do not
save these keys in the browser.
