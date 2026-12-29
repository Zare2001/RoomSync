'use strict';
const os = require('os');
const { execFileSync } = require('child_process');

// VPN tunnels, AirDrop links and virtual machines: other laptops can't reach these.
// On an iPhone "bridge" is its own hotspot, which laptops do join, and pdp_ip is the mobile network, where nobody can reach it.
const PHONE = process.platform === 'ios';
const PHONE_LAN = /^(en|bridge)\d/;
const VIRTUAL = /^(utun|awdl|llw|bridge|docker|br-|veth|vmnet|vnic|ap\d|tun|tap|tailscale)/i;

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (PHONE && !PHONE_LAN.test(name)) continue;
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4 && !a.internal && !a.address.startsWith('169.254.')) {
        out.push({ address: a.address, virtual: !PHONE && VIRTUAL.test(name) });
      }
    }
  }
  out.sort((a, b) => a.virtual - b.virtual);
  return out;
}

let cachedName;
function localHostName() {
  if (cachedName !== undefined) return cachedName;
  let name = '';
  if (PHONE) return (cachedName = ''); // an iPhone does not tell apps its name
  if (process.platform === 'darwin') {
    try {
      name = execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { /* fall back below */ }
  }
  if (!name) name = os.hostname().split('.')[0];
  name = name.replace(/[^A-Za-z0-9-]/g, '').slice(0, 63);
  cachedName = name ? `${name}.local` : '';
  return cachedName;
}

function publicUrls(port) {
  const all = lanAddresses();
  const real = all.filter((a) => !a.virtual);
  const urls = (real.length ? real : all).map((a) => `https://${a.address}:${port}`);
  if (localHostName()) urls.push(`https://${localHostName()}:${port}`);
  return urls;
}

module.exports = { lanAddresses, localHostName, publicUrls };
