# ak-webassembly

## Testing

After the build and Playwright setup in README.md, run `npm test` for Chromium integration tests with local TLS fixtures (8788) and dev HTTP startup (8789). No real credentials are needed. For the dev smoke test only: `python3 -B test/browser_test.py build/demo BrowserTest.test_dev_loopback`.

Run `node --test test/transport.test.mjs` to check TTS receive bursts with a slow reader (no browser or credentials needed).

For presenter tests only, run `python3 -B test/browser_test.py build/demo -k presenter`. They cover deck extraction, playback and minimum stay, paused Opus buffering, pending-turn navigation and missing audio.

For the hosted relay after installing its dependencies, run `npm --prefix cloudflare run build && npm --prefix cloudflare test`. For Pages use `npm --prefix cloudflare run build:pages` instead of the Worker build. The browser suite covers rotated RTC IPs via approved DNS and rejection of unlisted RTC names.
