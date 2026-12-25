import {X509Certificate} from 'node:crypto';
import {rootCertificates} from 'node:tls';

const names = ['DigiCert Global Root G2', 'Go Daddy Root Certificate Authority - G2',
  'Amazon Root CA 3', 'Starfield Services Root Certificate Authority - G2'];
const certificates = rootCertificates.map(pem => new X509Certificate(pem));
export const rootsPem = names.map(name => {
  const root = certificates.find(cert => cert.ca && cert.subject.split('\n').includes(`CN=${name}`));
  if (!root) throw new Error(`Missing CA: ${name}`);
  return root.toString().trim();
}).join('\n') + '\n';
