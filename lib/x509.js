'use strict';
// Makes a self-signed certificate without any other program, for hosts that have no openssl (an iPhone).
const crypto = require('crypto');

const len = (n) => {
  if (n < 128) return Buffer.from([n]);
  const b = [];
  for (let v = n; v; v = Math.floor(v / 256)) b.unshift(v % 256);
  return Buffer.from([0x80 | b.length, ...b]);
};
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const oid = (text) => {
  const [a, b, ...rest] = text.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const part = [n % 128];
    for (let v = Math.floor(n / 128); v; v = Math.floor(v / 128)) part.unshift(0x80 | (v % 128));
    out.push(...part);
  }
  return tlv(0x06, Buffer.from(out));
};
/** UTCTime until 2049, GeneralizedTime after that, as the standard wants. */
const time = (d) => {
  const t = d.toISOString().replace(/[-:T]|\.\d+/g, '');
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(t.slice(2))) : tlv(0x18, Buffer.from(t));
};
const name = (o, cn) => seq(
  tlv(0x31, seq(oid('2.5.4.10'), tlv(0x0c, Buffer.from(o)))),
  tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn)))),
);
const extension = (id, critical, value) => seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, value));
const SHA256_RSA = seq(oid('1.2.840.113549.1.1.11'), tlv(0x05));

/** dns: names; ips: IPv4 addresses. Returns {cert, key} as PEM text. */
async function makeCert({ dns, ips, days, now = Date.now() }) {
  const pair = await new Promise((resolve, reject) => {
    crypto.generateKeyPair('rsa', { modulusLength: 2048 }, (e, publicKey, privateKey) => (e ? reject(e) : resolve({ publicKey, privateKey })));
  });
  const serial = crypto.randomBytes(12);
  serial[0] = (serial[0] & 0x3f) | 0x40; // positive, and never a leading zero
  const who = name('RoomSync', 'RoomSync local');
  const from = now - 3600 * 1000; // the clocks of the laptops may be a little behind
  const body = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version 3
    tlv(0x02, serial),
    SHA256_RSA,
    who,
    seq(time(new Date(from)), time(new Date(from + days * 86400 * 1000))),
    who,
    pair.publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(
      extension('2.5.29.19', true, seq()), // not an authority
      extension('2.5.29.15', true, tlv(0x03, Buffer.from([5, 0xa0]))), // digitalSignature, keyEncipherment
      extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
      extension('2.5.29.17', false, seq(
        ...dns.map((n) => tlv(0x82, Buffer.from(n, 'ascii'))),
        ...ips.map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))),
      )),
    )),
  );
  const der = seq(body, SHA256_RSA, tlv(0x03, Buffer.from([0]), crypto.sign('sha256', body, pair.privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

module.exports = { makeCert };
