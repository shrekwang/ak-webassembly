// Preload in the test relay only. Keep its Host, Origin and route checks;
// replace external DNS and the final TCP dial, never production policy.
import dns from 'node:dns/promises';
import net from 'node:net';
import {syncBuiltinESMExports} from 'node:module';

// A timed-out test runner cannot execute its relay teardown.
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();

const hosts = new Set(['h1.iot-dns.com', 'a1.tuyacn.com', 'edge.test', 'rtc.test']);
dns.lookup = async host => {
  if (!hosts.has(host)) throw new Error('Unexpected test destination');
  return {address: '1.1.1.1', family: 4};
};
const dial = net.connect;
net.connect = () => dial({host: '127.0.0.1', port: Number(process.env.FIXTURE_PORT)});
syncBuiltinESMExports();
