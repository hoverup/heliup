// SPDX-License-Identifier: GPL-3.0-only

import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

function parseArg(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function usage() {
  console.error(
    [
      'Usage:',
      '  node sign-manifest.mjs --keygen',
      '  node sign-manifest.mjs --sign <manifestPath> --key <privateKeyPath>',
      '  node sign-manifest.mjs --verify <manifestPath> --pub <publicKeyPath>',
    ].join('\n'),
  );
  process.exit(1);
}

const args = process.argv.slice(2);

if (args.includes('--keygen')) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  process.stdout.write(`${publicKey}\n${privateKey}`);
  process.exit(0);
}

const signPath = parseArg(args, '--sign');
if (signPath) {
  const keyPath = parseArg(args, '--key');
  if (!keyPath) usage();
  const [manifestBytes, privateKeyPem] = await Promise.all([
    readFile(signPath),
    readFile(keyPath, 'utf8'),
  ]);
  const signature = sign(null, manifestBytes, privateKeyPem).toString('base64');
  const sigPath = `${signPath}.sig`;
  await writeFile(sigPath, `${signature}\n`, 'utf8');
  console.log(`Wrote signature to ${sigPath}`);
  process.exit(0);
}

const verifyPath = parseArg(args, '--verify');
if (verifyPath) {
  const pubPath = parseArg(args, '--pub');
  if (!pubPath) usage();
  const sigPath = `${verifyPath}.sig`;
  const [manifestBytes, sigText, publicKeyPem] = await Promise.all([
    readFile(verifyPath),
    readFile(sigPath, 'utf8'),
    readFile(pubPath, 'utf8'),
  ]);
  const sig = Buffer.from(sigText.trim(), 'base64');
  const ok = sig.length === 64 && verify(null, manifestBytes, publicKeyPem, sig);
  if (ok) {
    console.log(`Signature OK: ${verifyPath}`);
    process.exit(0);
  }
  console.error(`Signature INVALID: ${verifyPath}`);
  process.exit(1);
}

usage();
