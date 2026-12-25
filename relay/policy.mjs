const iot = new Set([
  'h1.iot-dns.com', 'a.tuyacn.com', 'a1.tuyacn.com', 'a1.tuyaus.com', 'a1-ueaz.tuyaus.com',
  'a1.tuyaeu.com', 'a1-weaz.tuyaeu.com', 'a1.tuyain.com', 'a1-sg.iotbing.com',
]);

export function approved({host, port, sni}, routes) {
  return (sni === undefined && port === 443 && iot.has(host)) ||
    routes.some(r => r.host === host && r.port === port && r.sni === sni);
}

const sdk = ['agentic-kit.js', 'validation.js', 'voice.js', 'capture.worklet.js',
  'sdk.worker.js', 'tcp-tunnel.worker.js', 'transport.js', 'browser.mjs', 'browser.wasm'];
export const files = ['index.html', 'chat.css', 'chat.js', ...sdk.map(name => `sdk/${name}`)];

export function headers(authority, dev = false) {
  return {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; connect-src 'self' ${dev ? 'ws' : 'wss'}://${authority}; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`,
  };
}
