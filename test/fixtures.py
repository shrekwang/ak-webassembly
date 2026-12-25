"""Local TLS peers for the Wasm example. No live credentials or cloud access."""
import base64
import datetime as dt
import hmac
import json
import ssl
import struct
import sys
import time
from http.client import parse_headers
from pathlib import Path
from queue import Queue
from socketserver import BaseRequestHandler, ThreadingTCPServer
from threading import Event
from urllib.parse import parse_qsl, urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as pem
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

WASM = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WASM / 'deps/agentic-kit/modules/iot-client/test/mock'))
from atop_mock import aes_gcm_decrypt, aes_gcm_encrypt, verify_signature

DEVICE, SECRET, LOCAL = 'test-device-0123456789', 'test+&=%!#-12345', 'test@local?12345'
ROUTE = dict(host='edge.test', port=9443, sni='rtc.test')
ATOP = 'a1.tuyacn.com'
DNS = 'h1.iot-dns.com'


def certificates(folder):
    now = dt.datetime.now(dt.timezone.utc)
    key = ec.generate_private_key(ec.SECP256R1())
    ca = ec.generate_private_key(ec.SECP256R1())
    issuer = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, 'Test CA')])
    base = (x509.CertificateBuilder().issuer_name(issuer)
            .not_valid_before(now - dt.timedelta(days=2)))
    root = (base.subject_name(issuer).public_key(ca.public_key()).serial_number(1)
            .not_valid_after(now + dt.timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .sign(ca, hashes.SHA256()))
    (folder / 'ca.pem').write_bytes(root.public_bytes(pem.Encoding.PEM))
    (folder / 'key.pem').write_bytes(key.private_bytes(
        pem.Encoding.PEM, pem.PrivateFormat.PKCS8, pem.NoEncryption()))
    contexts = {}
    for serial, mode in enumerate(['valid', 'mismatch', 'expired', 'untrusted'], 2):
        names = [DNS, ATOP, 'rtc.test'] if mode != 'mismatch' else ['wrong.test']
        expires = now + dt.timedelta(days=-1 if mode == 'expired' else 1)
        signer = ec.generate_private_key(ec.SECP256R1()) if mode == 'untrusted' else ca
        leaf = (base.subject_name(x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, names[0])]))
                .public_key(key.public_key()).serial_number(serial).not_valid_after(expires)
                .add_extension(x509.SubjectAlternativeName([x509.DNSName(n) for n in names]), False)
                .sign(signer, hashes.SHA256()))
        cert = folder / f'{mode}.pem'
        cert.write_bytes(leaf.public_bytes(pem.Encoding.PEM))
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, folder / 'key.pem')
        contexts[mode] = ctx
    return contexts


class Cloud(ThreadingTCPServer):
    def __init__(self, folder):
        super().__init__(('127.0.0.1', 0), Peer)
        self.contexts = certificates(folder)
        self.contexts['valid'].set_servername_callback(self.select_certificate)
        self.sessions = Queue()
        self.errors = []
        self.reset()

    def reset(self):
        self.names = []
        self.tokens = []
        self.mode = {}
        self.response = 'ok'

    def select_certificate(self, sock, name, context):
        self.names.append(name)
        sock.name = name
        sock.context = self.contexts[self.mode.get(name, 'valid')]

    def handle_error(self, request, client_address):
        self.errors.append(sys.exc_info()[1])
        super().handle_error(request, client_address)


class Peer(BaseRequestHandler):
    def handle(self):
        self.request.settimeout(10)
        with self.server.contexts['valid'].wrap_socket(
                self.request, server_side=True, do_handshake_on_connect=False) as sock:
            try:
                sock.do_handshake()
            except (ssl.SSLError, ConnectionResetError):
                if sock.name in self.server.mode:
                    return
                raise
            with sock.makefile('rb') as stream:
                if sock.name == 'rtc.test':
                    session = Session(sock, stream, self.server.tokens[-1])
                    self.server.sessions.put(session)
                    session.finished.wait(15)
                    return
                method, path, _ = stream.readline().decode().split()
                headers = parse_headers(stream)
                body = stream.read(int(headers.get('content-length', 0)))
                if sock.name == DNS:
                    result = {}  # Force regional fallback.
                else:
                    assert sock.name == ATOP and method == 'POST'
                    params = dict(parse_qsl(urlsplit(path).query))
                    assert params['a'] == 'thing.ai.agent.token.get' and params['devId'] == DEVICE
                    assert verify_signature(params, SECRET)
                    assert body.startswith(b'data=')
                    assert isinstance(json.loads(aes_gcm_decrypt(SECRET.encode(), body[5:].decode())), dict)
                    encrypted = aes_gcm_encrypt(SECRET.encode(), json.dumps(self.token()))
                    result = {'result': base64.b64encode(bytes.fromhex(encrypted)).decode()}
                data = json.dumps(result).encode()
                sock.sendall(b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n'
                             b'Connection: close\r\nContent-Length: %d\r\n\r\n' % len(data))
                sock.sendall(data)

    def token(self):
        token = f'fixture-token-{len(self.server.tokens)}'
        self.server.tokens.append(token)
        reply = dict(success=True, t=int(time.time()), result={})
        if self.server.response == 'reject':
            return dict(success=False, errorCode='GATEWAY_NOT_EXISTS', t=reply['t'])
        if self.server.response != 'malformed':
            host = 'other.test' if self.server.response == 'route' else ROUTE['host']
            hosts, domains = [host], [ROUTE['sni']]
            if self.server.response == 'rotated':
                hosts = ['203.0.113.42']
            if self.server.response == 'unlisted':
                hosts, domains = ['203.0.113.42'], ['rtc-ai1-99.tuyacn.com']
            if self.server.response == 'alternate':
                hosts.insert(0, 'other.test')
                domains.insert(0, 'other.test')
            reply['result'] = dict(connect_conf=dict(hosts=hosts, domains=domains,
                                                     ecc_tls_port=ROUTE['port'], derived_client_id='derived'),
                                   session_conf=dict(agentToken=token))
        return reply


class Session:
    """RTC 2.1: verify the client's signed Frames and send signed replies."""
    def __init__(self, sock, stream, token):
        self.sock, self.stream = sock, stream
        self.finished = Event()
        self.seq = 0
        self.key = None
        attrs, _ = self.read(1)  # ClientHello
        assert attrs[12] == b'derived' and attrs[10][0] == 2
        self.key = HKDF(hashes.SHA256(), 32, attrs[10][1:], b'').derive(LOCAL.encode())
        attrs, _ = self.read(7)  # SessionNew
        assert attrs[45] == token.encode()
        session = json.loads(json.loads(attrs[111])['sessionAttributes'])
        assert session['tts.order.supports'] == [dict(format='pcm', sampleRate=16000,
                                                     bitDepth='16', channels=1)]
        self.sock.sendall(self.frame(7))

    def signature(self, data):
        sample = data if len(data) <= 64 else data[:32] + data[-32:]
        return hmac.digest(self.key, sample, 'sha256')

    def read(self, kind):
        header = self.stream.read(5)
        assert len(header) == 5, f'EOF waiting for Packet {kind}'
        data = self.stream.read(int.from_bytes(header[3:], 'big'))
        if self.key:
            data, sig = data[:-32], data[-32:]
            assert hmac.compare_digest(self.signature(header + data), sig)
        assert data[0] >> 1 == kind
        attrs = {}
        pos = 1
        if data[0] & 1:
            end = 5 + int.from_bytes(data[1:5], 'big')
            pos = 5
            while pos < end:
                tag, size = struct.unpack_from('!HH', data, pos)
                attrs[tag] = data[pos + 4:pos + 4 + size]
                pos += 4 + size
        return attrs, data[pos:]

    def expect_turn(self, message):
        self.read(35)  # EventStart
        assert self.read(34)[1][4:] == message.encode()
        self.read(35)  # EventPayloadsEnd
        self.read(35)  # EventEnd

    def expect_voice(self):
        attrs, _ = self.read(35)
        chat = json.loads(json.loads(attrs[111])['chatAttributes'])
        assert chat['asr.enableVad'] is False
        packets = []
        while True:
            attrs, body = self.read(31)
            flag = body[2] >> 6
            if flag == 3:
                assert len(body) == 8 and len(packets) >= 2
                break
            assert flag == (2 if packets else 1)
            if not packets:
                assert attrs[80] == b'111 1 16 16000 0 16000 40 80'
            else:
                assert 80 not in attrs
            assert len(body) == 88
            packets.append(body[8:])
        assert self.read(35)[1][:2] == b'\x00\x01'
        assert self.read(35)[1][:2] == b'\x00\x02'
        return packets

    def audio(self, samples, params=b'101 1 16 16000'):
        if params is None:  # MIDDLE inherits the START packet's audio parameters.
            return self.frame(31, struct.pack('!HBBI', 2, 128, 0, 0) + samples)
        attr = struct.pack('!IHH', len(params) + 4, 80, len(params)) + params
        return self.frame(31, attr + struct.pack('!HBBI', 2, 64, 0, 0) + samples, True)

    def frame(self, kind, body=b'', attrs=False):
        self.seq += 1
        data = struct.pack('!BHHB', 0x22, self.seq, len(body) + 33, kind << 1 | attrs) + body
        return data + self.signature(data)

    def text(self, data, flag=0):
        return self.frame(34, struct.pack('!HBB', 4, flag << 6, self.seq) + data)

    def end(self):
        return self.frame(35, b'\x00\x02')
