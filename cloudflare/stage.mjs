import {lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {files} from '../relay/policy.mjs';
import {rootsPem} from '../relay/roots.mjs';

const output = new URL('./.public/', import.meta.url);

rmSync(output, {recursive: true, force: true});
mkdirSync(new URL('sdk/', output), {recursive: true});
for (const name of files) {
  const input = new URL(`../build/demo/${name}`, import.meta.url);
  if (!lstatSync(input).isFile()) throw new Error(`Invalid asset: ${name}`);
  const data = readFileSync(input);
  if (data.includes('PRIVATE KEY-----')) throw new Error(`Unexpected key in ${name}`);
  writeFileSync(new URL(name, output), data);
}
writeFileSync(new URL('roots.pem', output), rootsPem);
console.log('Static assets:', [...files, 'roots.pem'].join(', '));
