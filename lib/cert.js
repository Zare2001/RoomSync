'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { makeCert } = require('./x509');
const { lanAddresses, localHostName } = require('./net');

const DAYS = 397; // browsers reject longer-lived certificates
const RENEW_BEFORE_MS = 14 * 24 * 3600 * 1000;

function wantedNames() {
  const dns = ['localhost'];
  if (localHostName()) dns.push(localHostName());
  const ips = [...new Set(['127.0.0.1', ...lanAddresses().map((a) => a.address)])];
  return { dns, ips };
}

function isUsable(certPem, keyPem, names) {
  try {
    const cert = new crypto.X509Certificate(certPem);
    if (!cert.checkPrivateKey(crypto.createPrivateKey(keyPem))) return false;
    if (Date.parse(cert.validTo) - Date.now() < RENEW_BEFORE_MS) return false;
    if (Date.parse(cert.validFrom) > Date.now()) return false;
    const san = new Set((cert.subjectAltName || '').split(', '));
    return names.dns.every((n) => san.has(`DNS:${n}`)) && names.ips.every((n) => san.has(`IP Address:${n}`));
  } catch {
    return false;
  }
}

function runOpenssl(args) {
  return new Promise((resolve, reject) => {
    execFile('openssl', args, (err, _out, stderr) => {
      if (!err) return resolve();
      reject(new Error(err.code === 'ENOENT'
        ? 'The "openssl" program was not found. It is part of macOS; on other systems please install it.'
        : `openssl could not create the certificate: ${stderr || err.message}`));
    });
  });
}

/** Returns {cert, key, created}, creating a new pair when addresses changed or expiry is near. `openssl: false` = without that program. */
async function ensureCert(dataDir, { openssl = true } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const certFile = path.join(dataDir, 'cert.pem');
  const keyFile = path.join(dataDir, 'key.pem');
  const names = wantedNames();
  try {
    const cert = fs.readFileSync(certFile);
    const key = fs.readFileSync(keyFile);
    if (isUsable(cert, key, names)) {
      fs.chmodSync(keyFile, 0o600);
      return { cert, key, created: false };
    }
  } catch { /* not there yet */ }

  // mkdtemp makes a 0700 folder, so the key is never readable by others, not even briefly.
  const tmp = fs.mkdtempSync(path.join(dataDir, 'cert-'));
  try {
    const f = (n) => path.join(tmp, n);
    // A config file, because `-addext` is missing from older macOS LibreSSL.
    const conf = [
      '[req]', 'prompt = no', 'distinguished_name = dn', 'x509_extensions = ext',
      '[dn]', 'O = RoomSync', 'CN = RoomSync local',
      '[ext]', 'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage = serverAuth', 'subjectAltName = @san',
      '[san]',
      ...names.dns.map((n, i) => `DNS.${i + 1} = ${n}`),
      ...names.ips.map((n, i) => `IP.${i + 1} = ${n}`), '',
    ].join('\n');
    if (!openssl) {
      const made = await makeCert({ ...names, days: DAYS });
      fs.writeFileSync(f('key.pem'), made.key, { mode: 0o600 });
      fs.writeFileSync(f('cert.pem'), made.cert);
    } else {
      fs.writeFileSync(f('c.cnf'), conf);
      await runOpenssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', String(DAYS),
        '-set_serial', `0x1${crypto.randomBytes(8).toString('hex')}`,
        '-config', f('c.cnf'), '-keyout', f('key.pem'), '-out', f('cert.pem')]);
    }
    fs.chmodSync(f('key.pem'), 0o600);
    fs.renameSync(f('key.pem'), keyFile);
    fs.renameSync(f('cert.pem'), certFile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), created: true };
}

module.exports = { ensureCert };
