// In iot_region_t order. Never coerce or trim a key.
export const regions = ['AY', 'AZ', 'UEAZ', 'EU', 'WEAZ', 'IN', 'SG'];
const encoder = new TextEncoder();

function encode(value, min, max, name) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0')) {
    throw new Error(`Invalid ${name}.`);
  }
  const bytes = encoder.encode(value);
  if (bytes.length < min || bytes.length > max) {
    throw new Error(`${name} must be ${min} to ${max} UTF-8 bytes.`);
  }
  return bytes;
}

export function validateCredentials({device_id, sec_key, local_key, region}) {
  if (!regions.includes(region)) throw new Error('Choose a supported production region.');
  return [encode(device_id, 1, 31, 'Device ID'), encode(sec_key, 16, 31, 'Secret key'),
          encode(local_key, 16, 31, 'Local key')];
}

// A single device from a pipe-delimited table. Remove only the table's
// one space on either side of each value, never whitespace inside a key.
export function parseDeviceTable(text, region) {
  const rows = text.split(/\r?\n/).filter(line => line.startsWith('|'));
  const invalid = new Error('Choose a single-device table with devId, secKey and localKey columns.');
  if (rows.length !== 2 || !rows.every(line => line.endsWith('|'))) throw invalid;
  const headers = rows[0].slice(1, -1).split('|').map(name => name.trim());
  const cells = rows[1].slice(1, -1).split('|');
  if (cells.length !== headers.length) throw invalid;
  function field(name) {
    const index = headers.indexOf(name);
    if (index < 0 || index !== headers.lastIndexOf(name) || !/^ .* $/.test(cells[index])) throw invalid;
    return cells[index].slice(1, -1);
  }
  return {device_id: field('devId'), sec_key: field('secKey'), local_key: field('localKey'), region};
}

export const encodeText = text => encode(text, 1, 4096, 'Message');

// The SDK derives Opus duration from packet size assuming 16 kbit/s CBR.
export const packetMs = 40, packetBytes = 80, maxSeconds = 20;
export function validateVoice(packets) {
  // The encoder may emit one additional packet on flush.
  if (!(packets instanceof Uint8Array) || !packets.length || packets.length % packetBytes ||
      packets.length > (maxSeconds * 1000 / packetMs + 1) * packetBytes) {
    throw new Error('Invalid Opus recording.');
  }
}
