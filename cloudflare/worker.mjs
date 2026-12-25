import {connect} from 'cloudflare:sockets';
import {files, headers} from '../relay/policy.mjs';
import {bridge, routes} from './tunnel.mjs';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const deny = status => new Response(null, {status, headers: {'Cache-Control': 'no-store'}});
    if (url.protocol !== 'https:' || request.method !== 'GET' || url.search ||
        (origin !== null && origin !== url.origin)) return deny(403);
    if (url.pathname === '/tcp') {
      if (origin !== url.origin || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return deny(403);
      const [client, server] = Object.values(new WebSocketPair());
      if (!bridge(server, connect)) return deny(429);
      return new Response(null, {status: 101, webSocket: client});
    }
    const policy = headers(url.host, false, url.pathname);
    if (url.pathname === '/routes.json') return Response.json(routes, {headers: policy});
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (name !== 'roots.pem' && !files.includes(name)) return deny(404);
    const asset = await env.ASSETS.fetch(new URL('/' + name, url).href);
    if (asset.status !== 200) return deny(404);
    const response = new Response(asset.body, asset);
    for (const [key, value] of Object.entries(policy)) response.headers.set(key, value);
    return response;
  },
};
