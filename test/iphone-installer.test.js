'use strict';
// "Install on iPhone.command" with Apple's tools replaced by actors that follow a scenario.
// The bash script and its JavaScript run for real; only xcrun, xcodebuild, security, defaults, open... are played.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const IPHONE = path.join(__dirname, '..', 'iphone');
const COMMAND = 'Install on iPhone.command';
const PROJECT = path.join(IPHONE, 'RoomSync.xcodeproj');
const PBX = path.join(PROJECT, 'project.pbxproj');

const ACTOR = String.raw`
const fs = require('fs'), path = require('path');
const tool = path.basename(process.argv[1]), args = process.argv.slice(2), dir = process.env.FAKE_DIR;
const sc = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
fs.appendFileSync(path.join(dir, 'calls'), [tool, ...(tool === 'osascript' ? [] : args)].join(' ') + '\n');
const next = (key, fallback) => { // the answers of a list one after the other, the last one stays
  if (!(key in sc)) return fallback;
  const f = path.join(dir, 'n-' + key), n = fs.existsSync(f) ? +fs.readFileSync(f, 'utf8') : 0;
  fs.writeFileSync(f, String(n + 1));
  return sc[key][Math.min(n, sc[key].length - 1)];
};
const has = (...w) => w.every((x) => args.includes(x));
const end = (a) => { if (a && a.out) process.stdout.write(a.out + '\n'); process.exit(a && a.rc || 0); };
const json = (result, rc) => {
  if (result) fs.writeFileSync(args[args.indexOf('--json-output') + 1], JSON.stringify({ info: { outcome: 'success', x: null }, result }));
  process.exit(rc || 0);
};
if (tool === 'xcode-select') end({ out: '/Library/Developer/CommandLineTools' });
if (tool === 'osascript') { console.log(new Function(args[3] + '\nreturn run(arguments[0]);')([args[4]])); process.exit(0); }
if (tool === 'ioreg') end({ out: next('usb', false) ? '+-o Root\n  +-o iPhone@01100000  <class IOUSBHostDevice>' : '+-o Root' });
if (tool === 'defaults') {
  const t = next(args[2] === 'IDEProvisioningTeamByIdentifier' ? 'teams' : 'oldTeams', null);
  end(t ? { out: t } : { rc: 1, out: 'The domain/default pair of (com.apple.dt.Xcode, ' + args[2] + ') does not exist' });
}
if (tool === 'security') {
  if (args[0] === 'find-identity') end({ out: next('identities', '     0 valid identities found') });
  if (args[0] === 'find-certificate') end({ out: sc.pem });
  if (args[0] === 'cms') end({ out: '<plist><dict>\n<string>' + (sc.permit || 'group.dev.roomsync.app.abcde12345') + '</string>\n<key>ExpirationDate</key>\n<date>2027-01-05T10:00:00Z</date>\n</dict></plist>' });
}
if (tool === 'npm') {
  const a = next('npm', { rc: 0 }), ws = path.join(args[args.indexOf('--prefix') + 1], 'node_modules/ws');
  if (!a.rc) { fs.mkdirSync(ws, { recursive: true }); fs.writeFileSync(path.join(ws, 'package.json'), '{}'); }
  end(a);
}
if (tool === 'curl') { // goes on where the file on the disk ends, as --continue-at - does
  const a = next('curl', {}), to = args[args.indexOf('--output') + 1], all = fs.readFileSync(path.join(dir, 'engine.zip'));
  const have = fs.existsSync(to) ? fs.statSync(to).size : 0;
  if (a.take || !a.rc) fs.appendFileSync(to, a.damaged ? Buffer.alloc(all.length - have, 7) : all.subarray(have, a.take || all.length));
  end(a);
}
if (tool === 'xcodebuild') {
  if (args[0] === '-version') end({ out: 'Xcode ' + (sc.xcode || '27.1') + '\nBuild version 27B5' });
  if (args[0] === '-license') end(next('license', { rc: 0 }));
  if (args[0] === '-checkFirstLaunchStatus') end(next('firstLaunch', { rc: 0 }));
  if (args[0] === '-downloadPlatform') end(next('download', { out: 'Downloading iOS 27.1: 100%' }));
  const a = next('build', { rc: 0 });
  if (!a.rc) {
    const i = args.indexOf('-derivedDataPath');
    const products = i < 0 ? args.find((x) => x.startsWith('SYMROOT=')).slice(8) : path.join(args[i + 1], 'Build/Products');
    fs.mkdirSync(path.join(products, 'Release-iphoneos/RoomSync.app'), { recursive: true });
  }
  end(a.rc ? a : { out: 'CompileC RSTunnel.o Unable to log in\n** BUILD SUCCEEDED **' });
}
if (tool === 'xcrun') {
  if (args[0] === 'xctrace') end(next('xctrace', { out: '== Devices ==\nMacBook (0A1B2C3D-0000-1111-2222-333344445555)\n' }));
  if (has('list', 'devices')) { const d = next('phones', []); d ? json({ devices: d }) : process.exit(1); }
  if (has('info', 'lockState')) json({ passcodeRequired: next('locked', false), unlockedSinceBoot: true });
  if (has('info', 'details')) { const m = next('devmode', 'enabled'); m ? json({ deviceProperties: { developerModeStatus: m } }) : process.exit(1); }
  if (has('install', 'app')) end(next('install', { out: 'App installed:' }));
  if (has('process', 'launch')) end(next('launch', { out: 'Launched application' }));
}
process.exit(0);
`;

const phone = (o = {}) => ({
  identifier: o.id || 'C0DE0001-AAAA-BBBB-CCCC-000000000001',
  connectionProperties: { pairingState: o.pairing || 'paired', transportType: o.transport || 'wired', tunnelState: o.tunnel || 'disconnected' },
  deviceProperties: { name: o.name || 'Zoë’s iPhone', osVersionNumber: o.ios || '27.1', developerModeStatus: 'enabled' },
  hardwareProperties: { deviceType: o.type || 'iPhone', platform: 'iOS', reality: 'physical', udid: o.udid || '00008140-000A1B2C3D4E5F60', marketingName: 'iPhone 17' },
});
const teamText = (...teams) => `{\n    "8E2B-ACCOUNT" =     (\n${teams.map(([id, name, free]) => `                {
            isFreeProvisioningTeam = ${free ? 1 : 0};
            teamID = ${id};
            teamName = "${name}";
            teamType = ${free ? '"Personal Team"' : 'Individual'};
        }`).join(',\n')}\n    );\n}`;
const FREE = ['ABCDE12345', 'Zo\\U00eb Test (Personal Team)', true];
const PAID = ['PAID567890', 'Test \\"Studio\\" BV', false];
const GOOD = { phones: [[phone()]], teams: [teamText(FREE)] };

// A zip like the one from GitHub, but tiny. The script's own constants for size and SHA-256 are set to it, so that
// the check and the unpacking run for real.
const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; };
function zip(files) {
  const parts = [], list = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(26);
    h.writeUInt16LE(10, 0); h.writeUInt32LE(crc(d), 10); h.writeUInt32LE(d.length, 14); h.writeUInt32LE(d.length, 18); h.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14); // comment, disk, attributes; then where it is
    tail.writeUInt32LE(at, 10);
    parts.push(Buffer.from('PK\x03\x04'), h, n, d);
    list.push(Buffer.concat([Buffer.from('PK\x01\x02\x0a\x00'), h, tail, n]));
    at += 30 + n.length + d.length;
  }
  const dir = Buffer.concat(list), end = Buffer.alloc(18);
  end.writeUInt16LE(list.length, 4); end.writeUInt16LE(list.length, 6); end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...parts, dir, Buffer.from('PK\x05\x06'), end]);
}
const ENGINE = zip({
  'NodeMobile.xcframework/Info.plist': 'both parts',
  'NodeMobile.xcframework/ios-arm64/NodeMobile.framework/NodeMobile': 'the engine',
  'NodeMobile.xcframework/ios-arm64/NodeMobile.framework/Headers/NodeMobile.h': 'int node_start(int argc, char *argv[]);',
  'NodeMobile.xcframework/ios-arm64_x86_64-simulator/NodeMobile.framework/NodeMobile': 'for the simulator',
  'include/node/node.h': 'not needed',
});
const CACHE = 'Library/Caches/RoomSync-iPhone';
const ENGINE_FILE = 'nodejs-mobile-v18.20.4-ios.zip';
const keep = (name, content) => ({ home }) => { fs.mkdirSync(path.join(home, CACHE), { recursive: true }); fs.writeFileSync(path.join(home, CACHE, name), content); };
const tree = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => !d.isDirectory())
  .map((d) => path.relative(dir, path.join(d.parentPath || d.path, d.name))).sort();
// what a RoomSync folder looks like after some use; the second list must never get into the app
const SERVED = ['server.js', 'phone-host.js', 'package.json', 'lib/room.js', 'public/index.html', 'public/js/app.js', 'node_modules/ws/package.json', 'node_modules/ws/LICENSE', 'node_modules/ws/lib/websocket.js'];
const PRIVATE = ['music/My song.mp3', 'movies/Holiday.mp4', 'data/key.pem', 'data/iphone-team', '.env', 'test/room.test.js', 'start.command', 'native/tap.m', 'package-lock.json',
  'lib/.DS_Store', 'public/.env', 'public/.git/config', 'node_modules/.package-lock.json', 'node_modules/other/index.js'];

function install(t, scenario, answers = '', env = {}, prepare) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room sync '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'RoomSync', 'iphone');
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(app, 'App'), { recursive: true });
  fs.mkdirSync(path.join(app, 'RoomSync.xcodeproj'));
  fs.mkdirSync(path.join(app, 'Icons'));
  fs.mkdirSync(path.join(dir, 'Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform'), { recursive: true });
  fs.mkdirSync(bin); fs.mkdirSync(home);
  for (const f of [...SERVED, ...PRIVATE]) {
    fs.mkdirSync(path.dirname(path.join(dir, 'RoomSync', f)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'RoomSync', f), f === 'data/iphone-team' ? '' : `// ${f}\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(dir, 'engine.zip'), ENGINE);
  fs.writeFileSync(path.join(app, COMMAND), fs.readFileSync(path.join(IPHONE, COMMAND), 'utf8')
    .replace(/^ENGINE_BYTES=\d+$/m, `ENGINE_BYTES=${ENGINE.length}`)
    .replace(/^ENGINE_SHA=[0-9a-f]{64}$/m, `ENGINE_SHA=${crypto.createHash('sha256').update(ENGINE).digest('hex')}`));
  // with the App Group, as when both .entitlements files are there; scenario.group = false: a project without
  fs.writeFileSync(path.join(app, 'RoomSync.xcodeproj/project.pbxproj'), fs.readFileSync(PBX, 'utf8').replace(/^\t+CODE_SIGN_ENTITLEMENTS = .*\n/gm, '')
    .replace(/^(\t+)CODE_SIGN_STYLE = Automatic;\n/gm, (line, tabs) => (scenario.group === false ? '' : `${tabs}CODE_SIGN_ENTITLEMENTS = App/RoomSync.entitlements;\n`) + line));
  fs.writeFileSync(path.join(app, 'App/main.m'), 'int main(void) { return 0; }\n');
  for (const f of ['Shared/RSSource.m', 'Broadcast/RSBroadcast.m', 'Broadcast/Info.plist']) {
    fs.mkdirSync(path.dirname(path.join(app, f)), { recursive: true });
    fs.writeFileSync(path.join(app, f), `${f}\n`);
  }
  fs.writeFileSync(path.join(dir, 'actor.js'), ACTOR);
  for (const n of ['xcrun', 'xcodebuild', 'security', 'defaults', 'open', 'osascript', 'ioreg', 'mdfind', 'xcode-select', 'xattr', 'sw_vers', 'curl', 'npm']) {
    fs.writeFileSync(path.join(bin, n), `#!${process.execPath}\n${ACTOR}`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(scenario));
  if (prepare) prepare({ dir, app, home, data: path.join(dir, 'RoomSync/data') });
  const e = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, FAKE_DIR: dir, ROOMSYNC_APPS: path.join(dir, 'Applications'), ROOMSYNC_POLL: '0', ROOMSYNC_LOOKS: '6', ...env };
  delete e.DEVELOPER_DIR;
  const r = spawnSync('/bin/bash', [path.join(app, COMMAND)], { input: answers, env: e, encoding: 'utf8', timeout: 60000 });
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  return { code: r.status, out: r.stdout + r.stderr, stderr: r.stderr, dir, home, project: path.join(home, CACHE, 'project'), cache: (f) => read(path.join(home, CACHE, f)), calls: read(path.join(dir, 'calls')), log: read(path.join(dir, 'RoomSync/data/iphone-install.log')), team: read(path.join(dir, 'RoomSync/data/iphone-team')), scenario };
}
const count = (text, re) => (text.match(new RegExp(re, 'g')) || []).length;

test('everything ready: builds, installs, opens', (t) => {
  const r = install(t, GOOD);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, '');
  assert.match(r.out, /DONE: RoomSync is on "Zoë’s iPhone" and open/);
  assert.match(r.out, /Zoë Test \(Personal Team\) \(free Apple ID/);
  assert.match(r.out, /7 days \(this one until .*2027/);
  assert.match(r.calls, /-destination id=00008140-000A1B2C3D4E5F60 .*-allowProvisioningUpdates -allowProvisioningDeviceRegistration DEVELOPMENT_TEAM=ABCDE12345 /);
  assert.match(r.calls, /device process launch --device C0DE0001-\S+ dev\.roomsync\.app\.abcde12345/);
  assert.equal(r.team, 'ABCDE12345\n');
  assert.match(r.log, /RESULT: DONE/);
  const copy = fs.readFileSync(path.join(r.home, 'Library/Caches/RoomSync-iPhone/project/RoomSync.xcodeproj/project.pbxproj'), 'utf8');
  // the app and its extension each have their own name; one name for all on the command line would break the extension
  assert.doesNotMatch(r.calls, /PRODUCT_BUNDLE_IDENTIFIER/);
  assert.equal(count(copy, 'DEVELOPMENT_TEAM = ABCDE12345;'), 4);
  assert.equal(count(copy, 'PRODUCT_BUNDLE_IDENTIFIER = "?dev\\.roomsync\\.app\\.abcde12345"?;'), 2);
  assert.equal(count(copy, 'PRODUCT_BUNDLE_IDENTIFIER = "?dev\\.roomsync\\.app\\.abcde12345\\.broadcast"?;'), 2);
  assert.doesNotMatch(copy, /DEVELOPMENT_TEAM:lower|DEVELOPMENT_TEAM = "";/);
  for (const f of ['Shared/RSSource.m', 'Broadcast/RSBroadcast.m', 'Broadcast/Info.plist']) assert.ok(fs.existsSync(path.join(r.project, f)), f);
  assert.match(fs.readFileSync(PBX, 'utf8'), /DEVELOPMENT_TEAM = "";/);
});

test('no iPhone, then one that is not trusted, then ready', (t) => {
  const r = install(t, { ...GOOD, phones: [[], [], [phone({ pairing: 'unpaired' })], [phone()]] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /do not see an iPhone yet[\s\S]*Tap Trust when it asks[\s\S]*DONE/);
  assert.match(r.calls, /manage pair --device C0DE0001/);
});

test('a phone that is far away or an iPad on Wi-Fi is not taken; never an endless wait', (t) => {
  const r = install(t, { ...GOOD, phones: [[phone({ tunnel: 'unavailable' }), phone({ type: 'iPad', transport: 'localNetwork' })]] });
  assert.equal(r.code, 1);
  assert.match(r.out, /NO IPHONE FOUND/);
  assert.doesNotMatch(r.calls, /install app/);
});

test('devicectl gives nothing: the list of xctrace is used', (t) => {
  const r = install(t, { ...GOOD, phones: [null], devmode: [null], xctrace: [{ out: '== Devices ==\nMac (0A1B2C3D-0000-1111-2222-333344445555)\nOla’s Apple Watch (12.0) (00008301-000A1B2C3D4E5F61)\nOla (work) (18.1) (00008120-000A1B2C3D4E5F60)\n\n== Simulators ==\niPhone 17 (27.0) (0A1B2C3D-0000-1111-2222-333344445556)' }] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /OK: "Ola \(work\)", iOS 18\.1/);
  assert.match(r.out, /could not read whether Developer Mode/);
});

test('two iPhones: asks, and asks again after nonsense', (t) => {
  const r = install(t, { ...GOOD, phones: [[phone({ name: 'One' }), phone({ name: 'Two', id: 'SECOND', udid: '00008150-000A1B2C3D4E5F61' })]] }, 'x\n7\n2\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /number from 1 to 2/);
  assert.match(r.calls, /install app --device SECOND/);
});

test('iOS too old: 16.3 stops, 16.4 is fine', (t) => {
  const old = install(t, { ...GOOD, phones: [[phone({ ios: '16.3.1' })]] });
  assert.equal(old.code, 1);
  assert.match(old.out, /has iOS 16\.3\.1\. RoomSync needs iOS 16\.4 or newer/);
  assert.equal(install(t, { ...GOOD, phones: [[phone({ ios: '16.4' })]] }).code, 0);
});

test('locked phone: waits, goes on by itself, never for ever', (t) => {
  const r = install(t, { ...GOOD, locked: [true, true, false] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /iPhone is locked\. Unlock it/);
  assert.equal(install(t, { ...GOOD, locked: [true] }).code, 0);
});

test('Developer Mode off, phone restarts, then on', (t) => {
  const r = install(t, { ...GOOD, devmode: ['disabled', 'disabled', null, 'enabled'] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Privacy & Security, scroll to the very bottom, tap Developer Mode/);
  assert.match(r.out, /OK: Developer Mode is on/);
  const never = install(t, { ...GOOD, devmode: ['disabled'] });
  assert.equal(never.code, 1);
  assert.match(never.out, /DEVELOPER MODE IS STILL OFF/);
});

test('no team: opens Xcode, explains, looks again after Return', (t) => {
  const r = install(t, { ...GOOD, teams: [null, null, teamText(FREE)] }, '\n\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Xcode > Settings, then Accounts[\s\S]*never into this one[\s\S]*still do not see a team[\s\S]*DONE/);
  assert.match(r.calls, /open -a .*Xcode\.app/);
  const none = install(t, { ...GOOD, teams: [null] });
  assert.equal(none.code, 1);
  assert.match(none.out, /NO APPLE ID IN XCODE YET/);
});

test('two teams: menu, remembered, chosen again when it is gone', (t) => {
  const two = { ...GOOD, teams: [teamText(FREE, PAID)] };
  const r = install(t, two, '2\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2\) Test "Studio" BV - paid developer account/);
  assert.equal(r.team, 'PAID567890\n');
  const save = (id) => ({ data }) => { fs.writeFileSync(path.join(data, 'iphone-team'), `${id}\n`); };
  const known = install(t, two, '', {}, save('PAID567890'));
  assert.equal(known.code, 0, known.out);
  assert.match(known.calls, /DEVELOPMENT_TEAM=PAID567890/);
  assert.equal(install(t, two, '', {}, save('GONE000000')).out.includes('NO TEAM CHOSEN'), true);
});

test('the older team list of Xcode, and a certificate as last source', (t) => {
  assert.match(install(t, { ...GOOD, teams: [null], oldTeams: [teamText(FREE)] }).calls, /DEVELOPMENT_TEAM=ABCDE12345/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cert-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const c = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k'), '-days', '9', '-subj', '/UID=USER123456/CN=Apple Development: someone@example.com (USER123456)/OU=CERTTEAM01/O=Some One/C=US'], { encoding: 'utf8' });
  if (c.status !== 0) { t.diagnostic('no openssl'); return; }
  const r = install(t, { ...GOOD, teams: [null], identities: ['  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: someone@example.com (USER123456)"\n     1 valid identities found'], pem: c.stdout });
  assert.equal(r.code, 0, r.out);
  assert.match(r.calls, /DEVELOPMENT_TEAM=CERTTEAM01/);
  assert.match(r.out, /OK: Some One/);
  assert.doesNotMatch(r.log, /someone@example\.com/);
});

test('build errors become one plain sentence', (t) => {
  const noise = 'CompileC /b/RSTunnel.o /p/RSTunnel.m normal arm64\n    /Applications/Xcode.app/Contents/Developer/Toolchains/X.xctoolchain/usr/bin/clang -DMinimumOSVersion RSTunnel.m\n/p/A.m:3:4: warning: No Accounts: passcode protected\n';
  const cases = [
    ['error: No Accounts: Add a new account in Accounts settings. (in target \'RoomSync\')', /not signed in with your Apple ID/],
    ['error: No Account for Team "ABCDE12345". Add a new account in Accounts settings', /not signed in with your Apple ID/],
    ['error: Failed Registering Bundle Identifier: The app identifier "dev.roomsync.app.abcde12345" cannot be registered to your development team because it is not available.', /already belongs to somebody else/],
    ['error: Communication with Apple failed: Your maximum App ID limit has been reached. You may create up to 10 App IDs every 7 days.', /only 10 apps in 7 days.*RoomSync counts as 2/],
    ['/x/App/AppDelegate.m:12:9: error: unknown type name \'Foo\'', /source code does not fit this version of Xcode/],
    ['error: Your team has no devices from which to generate a provisioning profile.', /does not know this iPhone/],
    ['error: No profiles for \'dev.roomsync.app.abcde12345\' were found', /did not give out the permit/],
    ['RoomSync.app: errSecInternalComponent\nCommand CodeSign failed with a nonzero exit code', /did not let Xcode use your signing key/],
    ['RoomSync.app: resource fork, Finder information, or similar detritus not allowed', /Finder added marks/],
    ['error: Unable to process request - PLA Update available', /new terms/],
    ['error: No profiles for \'dev.roomsync.app.abcde12345.broadcast\' were found', /did not give out the permit/],
    ['error: Embedded binary\'s bundle identifier is not prefixed with the parent app\'s bundle identifier.', /its part that plays the sound of other apps do not fit together/],
    ['error: Embedded binary is not signed with the same certificate as the parent app. Verify the embedded binary target\'s code sign settings match the parent app\'s.', /do not fit together/],
    ['error: something never seen', /does not know/],
  ];
  for (const [line, sentence] of cases) {
    const r = install(t, { ...GOOD, build: [{ rc: 65, out: `${noise}${line}\n** BUILD FAILED **` }] });
    assert.equal(r.code, 1, line);
    assert.match(r.out, sentence, line);
    assert.match(r.out, /NOT INSTALLED/, line);
    assert.ok(r.log.includes(line), 'the log has the original line');
  }
});

test('a build that works at the second try; x opens the project in Xcode', (t) => {
  const fail = { rc: 65, out: 'error: Unable to log in with account. The login details were rejected.' };
  assert.equal(install(t, { ...GOOD, build: [fail, { rc: 0 }] }, '\n').code, 0);
  const r = install(t, { ...GOOD, build: [fail] }, 'x\n');
  assert.equal(r.code, 1);
  assert.match(r.out, /1\. In the bar at the top[\s\S]*3\. Click the play button/);
  assert.match(r.calls, /open -a \S*.*project\/RoomSync\.xcodeproj/);
});

test('app and extension do not fit: the second try makes both afresh', (t) => {
  const old = ({ home }) => { fs.mkdirSync(path.join(home, CACHE, 'derived/Build/Intermediates.noindex'), { recursive: true }); };
  const r = install(t, { ...GOOD, build: [{ rc: 65, out: 'error: Embedded binary is not signed with the same certificate as the parent app.' }, { rc: 0 }] }, '\n', {}, old);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(r.home, CACHE, 'derived/Build/Intermediates.noindex')));
});

test('ScreenCaptureKit is linked only when this Xcode has it', (t) => {
  const line = /\/\* ScreenCaptureKit\.framework in Frameworks \*\//;
  assert.match(fs.readFileSync(PBX, 'utf8'), line);
  const copy = (r) => fs.readFileSync(path.join(r.project, 'RoomSync.xcodeproj/project.pbxproj'), 'utf8');
  assert.doesNotMatch(copy(install(t, GOOD)), line);
  assert.match(copy(install(t, GOOD, '', {}, ({ dir }) => fs.mkdirSync(path.join(dir, 'Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS.sdk/System/Library/Frameworks/ScreenCaptureKit.framework'), { recursive: true }))), line);
});

test('the extension is missing from the folder: says so before Xcode does', (t) => {
  const r = install(t, GOOD, '', {}, ({ app }) => fs.rmSync(path.join(app, 'Broadcast'), { recursive: true }));
  assert.equal(r.code, 1);
  assert.match(r.out, /FILES ARE MISSING/);
});

const builds = (r) => r.calls.split('\n').filter((l) => /^xcodebuild .* build$/.test(l)).map((l) => (/ CODE_SIGN_ENTITLEMENTS= RS_APP_GROUP= .*build$/.test(l) ? 'without' : 'with'));
test('App Group: built with it, and the summary and the log say so', (t) => {
  const r = install(t, GOOD);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(builds(r), ['with']);
  assert.doesNotMatch(r.calls, /CODE_SIGN_ENTITLEMENTS/);
  assert.match(r.out, /DONE[\s\S]*Built WITH the shared folder \(App Group\)/);
  assert.match(r.log, /App Group: group\.dev\.roomsync\.app\.abcde12345[\s\S]*permit of the app: has group[\s\S]*permit of the extension: has group[\s\S]*Built WITH/);
  assert.match(fs.readFileSync(path.join(r.project, 'RoomSync.xcodeproj/project.pbxproj'), 'utf8'), /RS_APP_GROUP = "?group\.dev\.roomsync\.app\.abcde12345"?;/);
  assert.match(install(t, { ...GOOD, permit: 'nothing' }).log, /! permit of the app: does not name group/);
  const none = install(t, { ...GOOD, group: false });
  assert.equal(none.code, 0, none.out);
  assert.doesNotMatch(none.out, /App Group/);
});

test('App Group refused by Apple: one calm line, built without it, no question', (t) => {
  for (const line of [
    'error: Provisioning profile "iOS Team Provisioning Profile: dev.roomsync.app.abcde12345" doesn\'t include the com.apple.security.application-groups entitlement.',
    'error: Provisioning profile "iOS Team Provisioning Profile: *" doesn\'t support the App Groups capability.',
    'error: Cannot create a iOS App Development provisioning profile for "dev.roomsync.app.abcde12345.broadcast". Personal development teams do not support the App Groups capability.',
    'error: An Application Group with Identifier \'group.dev.roomsync.app.abcde12345\' is not available. Please enter a different string.',
    'error: No profiles for \'dev.roomsync.app.abcde12345\' were found',
    'error: Entitlements file "RoomSync.entitlements" was modified during the build',
  ]) {
    const r = install(t, { ...GOOD, build: [{ rc: 65, out: `/p/RoomSync.xcodeproj: ${line} (in target 'RoomSync' from project 'RoomSync')\n** BUILD FAILED **` }, { rc: 0 }] });
    assert.equal(r.code, 0, line + r.out);
    assert.deepEqual(builds(r), ['with', 'without'], line);
    assert.equal(count(r.out, 'No problem: I build it without'), 1);
    assert.doesNotMatch(r.out, /What went wrong/);
    assert.match(r.out, /DONE[\s\S]*Built WITHOUT the shared folder/);
    assert.ok(r.log.includes(line), 'the log keeps what Apple said');
    assert.match(r.log, /App Group: none[\s\S]*Built WITHOUT/);
  }
});

test('App Group: another cause is asked about first, and every new try begins with the group', (t) => {
  const again = install(t, { ...GOOD, build: [{ rc: 65, out: 'error: No profiles for x' }, { rc: 65, out: 'error: No profiles for x' }, { rc: 0 }] }, '\n');
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(builds(again), ['with', 'without', 'with']);
  assert.match(again.out, /Built WITH the/);
  for (const out of [
    'error: No Accounts: Add a new account in Accounts settings.\nerror: No profiles for \'dev.roomsync.app.abcde12345\' were found',
    'error: The Internet connection appears to be offline.\nerror: No profiles for \'dev.roomsync.app.abcde12345\' were found',
    '/x/App/A.m:1:2: error: entitlement is no type',
    '    Provisioning Profile: "iOS Team Provisioning Profile: dev.roomsync.app.abcde12345"\n/usr/bin/codesign --entitlements x\nRoomSync.app: errSecInternalComponent',
  ]) {
    const r = install(t, { ...GOOD, build: [{ rc: 65, out }] });
    assert.equal(r.code, 1);
    assert.deepEqual(builds(r), ['with'], out);
  }
  const hand = install(t, { ...GOOD, build: [{ rc: 65, out: 'error: No profiles for x' }] }, 'x\n');
  assert.doesNotMatch(fs.readFileSync(path.join(hand.project, 'RoomSync.xcodeproj/project.pbxproj'), 'utf8'), /CODE_SIGN_ENTITLEMENTS/);
});

test('App Group refused by the iPhone: built again without it, and installed', (t) => {
  const r = install(t, { ...GOOD, install: [{ rc: 1, out: 'ERROR: Failed to verify code signature (0xe8008016) (The executable was signed with invalid entitlements.)' }, { rc: 0 }] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(builds(r), ['with', 'without']);
  assert.match(r.out, /iPhone does not take the app with the shared folder[\s\S]*DONE[\s\S]*Built WITHOUT/);
  const other = install(t, { ...GOOD, install: [{ rc: 1, out: 'ERROR: MismatchedApplicationIdentifierEntitlement: the application-identifier entitlement does not match' }] });
  assert.deepEqual(builds(other), ['with']);
  assert.match(other.out, /older RoomSync from another Apple ID/);
});

test('paid account: only a permit from before the App Group is put aside', (t) => {
  const permits = 'Library/Developer/Xcode/UserData/Provisioning Profiles';
  const prepare = ({ home }) => {
    fs.mkdirSync(path.join(home, permits), { recursive: true });
    fs.writeFileSync(path.join(home, permits, 'old.mobileprovision'), 'PAID567890.dev.roomsync.app.paid567890.broadcast');
    fs.writeFileSync(path.join(home, permits, 'new.mobileprovision'), 'PAID567890.dev.roomsync.app.paid567890 group.dev.roomsync.app.paid567890');
  };
  const left = (r) => fs.readdirSync(path.join(r.home, permits)).sort();
  const paid = { ...GOOD, teams: [teamText(PAID)] };
  assert.deepEqual(left(install(t, paid, '', {}, prepare)), ['new.mobileprovision']);
  assert.deepEqual(left(install(t, { ...paid, group: false }, '', {}, prepare)), ['new.mobileprovision', 'old.mobileprovision']);
});

const NO_PLATFORM = { rc: 70, out: 'xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\t\t{ id:0 }\n\n\tIneligible destinations for the "RoomSync" scheme:\n\t\t{ platform:iOS, name:Any iOS Device, error:iOS 27.1 is not installed. Please download and install the platform from Xcode > Settings > Components. }' };
test('iOS platform missing: tries without it, then offers the download with its size', (t) => {
  const quick = install(t, { ...GOOD, build: [NO_PLATFORM, { rc: 0 }] });
  assert.equal(quick.code, 0, quick.out);
  assert.match(quick.calls, /-target RoomSync -sdk iphoneos/);
  assert.doesNotMatch(quick.calls, /downloadPlatform/);
  const r = install(t, { ...GOOD, build: [NO_PLATFORM, { rc: 65, out: 'error: No profiles for x' }, { rc: 0 }] }, '\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /about 8 to 10 GB/);
  assert.match(r.calls, /-downloadPlatform iOS/);
});

test('phone is not a destination: builds for any iOS device', (t) => {
  const r = install(t, { ...GOOD, build: [{ rc: 70, out: 'xcodebuild: error: Unable to find a device matching the provided destination specifier' }, { rc: 0 }] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.calls, /generic\/platform=iOS/);
});

test('install errors: three apps, locked, connection', (t) => {
  for (const [line, sentence, code = 0] of [
    ['ERROR: The maximum number of apps for free development profiles has been reached. (0xe8008021)', /already has 3 apps from a free Apple ID/],
    ['ERROR: The device is passcode protected.', /The iPhone is locked/],
    ['ERROR: Appex bundle at PlugIns/RoomSyncBroadcast.appex is not valid', /The iPhone refuses the part of the app/, 1],
    ['ERROR: The tunnel connection was interrupted (com.apple.dt.CoreDeviceError error 4000)', /connection between the Mac and the iPhone broke/],
  ]) {
    const r = install(t, { ...GOOD, install: [{ rc: 1, out: line }, { rc: 0 }] }, '\n');
    assert.equal(r.code, code, r.out);
    assert.match(r.out, sentence);
  }
});

test('the engine: downloaded once and checked, unpacked without the simulator part', (t) => {
  const r = install(t, GOOD);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Step 5 of 7: Getting the engine that lets the iPhone host/);
  assert.match(r.out, /from GitHub[\s\S]*51 MB, only this once[\s\S]*60 MB bigger/);
  assert.equal(count(r.out, '60 MB'), 1);
  assert.deepEqual([...r.out.matchAll(/Step (\d) of (\d)/g)].map((m) => m[1] + m[2]), ['17', '27', '37', '47', '57', '67', '77']);
  assert.equal(count(r.calls, 'curl '), 1);
  assert.match(r.calls, /curl .*--fail .*--proto =https .*--retry 3 .*--continue-at - .*https:\/\/github\.com\/nodejs-mobile\/nodejs-mobile\/releases\/download\/v18\.20\.4\/nodejs-mobile-v18\.20\.4-ios\.zip/);
  assert.equal(r.cache(`${ENGINE_FILE}.part`), '');
  const frameworks = path.join(r.project, 'Frameworks/NodeMobile.xcframework');
  assert.deepEqual(tree(frameworks), ['Info.plist', 'ios-arm64/NodeMobile.framework/Headers/NodeMobile.h', 'ios-arm64/NodeMobile.framework/NodeMobile']);
  const plist = fs.readFileSync(path.join(frameworks, 'Info.plist'), 'utf8');
  assert.equal(count(plist, '<key>LibraryIdentifier</key>\\s+<string>ios-arm64</string>'), 1);
  assert.doesNotMatch(plist, /simulator/);
});

test('the engine is here already: no download, no word about it', (t) => {
  const r = install(t, GOOD, '', {}, keep(ENGINE_FILE, ENGINE));
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.calls, /curl/);
  assert.doesNotMatch(r.out, /MB/);
  // a file that changed on the disk is not trusted because of its name
  const changed = install(t, GOOD, '', {}, keep(ENGINE_FILE, Buffer.alloc(ENGINE.length, 1)));
  assert.equal(changed.code, 0, changed.out);
  assert.equal(count(changed.calls, 'curl '), 1);
});

test('the download goes on where it stopped', (t) => {
  const r = install(t, GOOD, '', {}, keep(`${ENGINE_FILE}.part`, ENGINE.subarray(0, 300)));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /I go on from there/);
  const cut = { rc: 18, out: 'curl: (18) end of response with 9 bytes missing' };
  const alone = install(t, { ...GOOD, curl: [{ ...cut, take: 200 }, { ...cut, take: 400 }, {}] }); // gets further each time: no question
  assert.equal(alone.code, 0, alone.out);
  assert.doesNotMatch(alone.out, /broke off/);
  assert.equal(count(alone.calls, 'curl '), 3);
  const broken = install(t, { ...GOOD, curl: [cut, {}] }, '\n');
  assert.equal(broken.code, 0, broken.out);
  assert.match(broken.out, /The download broke off[\s\S]*DONE/);
  const full = install(t, GOOD, '', {}, keep(`${ENGINE_FILE}.part`, ENGINE)); // complete, stopped just before the check
  assert.equal(full.code, 0, full.out);
  assert.doesNotMatch(full.calls, /curl/);
});

test('no download possible: says why, keeps the part, builds nothing', (t) => {
  for (const [rc, line, sentence] of [
    [6, 'curl: (6) Could not resolve host: github.com', /It seems to be offline/],
    [22, 'curl: (22) The requested URL returned error: 503', /did not give the file \(error 503\)/],
    [60, 'curl: (60) SSL certificate problem: self signed certificate in certificate chain', /no safe connection to GitHub/],
    [23, 'curl: (23) Failure writing output to destination', /disk of this Mac may be full/],
  ]) {
    const r = install(t, { ...GOOD, curl: [{ rc, out: line }] }, 'x\nq\n', {}, keep(`${ENGINE_FILE}.part`, ENGINE.subarray(0, 300)));
    assert.equal(r.code, 1, line);
    assert.match(r.out, sentence);
    assert.match(r.out, /NOT INSTALLED YET/);
    assert.doesNotMatch(r.out, /type x|three steps/, 'without the engine Xcode cannot help');
    assert.equal(r.cache(`${ENGINE_FILE}.part`).length > 0, true);
    assert.doesNotMatch(r.calls, /destination|install app/);
  }
});

test('a file with another fingerprint is deleted and never used', (t) => {
  for (const curl of [{ damaged: true }, { take: 50 }]) { // damaged; or a page of a hotel network that says OK
    const r = install(t, { ...GOOD, curl: [curl] }, '\n\n');
    assert.equal(r.code, 1);
    assert.match(r.out, /NOT THE RIGHT FILE[\s\S]*I deleted it/);
    assert.deepEqual(fs.readdirSync(path.join(r.home, CACHE)), []);
    assert.equal(count(r.calls, 'curl '), 1);
    assert.doesNotMatch(r.calls, /destination|install app/);
  }
});

test('Server: all that the host needs, and nothing private', (t) => {
  const r = install(t, GOOD);
  assert.deepEqual(tree(path.join(r.project, 'Server')), [...SERVED].sort());
  assert.deepEqual(tree(r.project).filter((f) => /music|movies|data|\.env|test|DS_Store/i.test(f)), []);
  for (const f of SERVED) assert.equal(fs.statSync(path.join(r.project, 'Server', f)).mode & 0o111, 0, `${f} is not a program`);
  const cut = install(t, GOOD, '', {}, ({ app }) => fs.rmSync(path.join(app, '../phone-host.js')));
  assert.equal(cut.code, 1);
  assert.match(cut.out, /"phone-host\.js" is not in the RoomSync folder/);
});

test('Server made from this very folder is complete, starts, and asks nothing that the engine on the iPhone lacks', async (t) => {
  const real = ['server.js', 'phone-host.js', 'package.json', 'lib', 'public', 'node_modules/ws'];
  const r = install(t, GOOD, '', {}, ({ dir }) => {
    for (const f of ['lib', 'public', 'node_modules']) fs.rmSync(path.join(dir, 'RoomSync', f), { recursive: true });
    for (const f of real) fs.cpSync(path.join(ROOT, f), path.join(dir, 'RoomSync', f), { recursive: true });
  });
  assert.equal(r.code, 0, r.out);
  const server = path.join(r.project, 'Server');
  const wanted = real.flatMap((f) => (fs.statSync(path.join(ROOT, f)).isDirectory() ? tree(path.join(ROOT, f)).map((x) => path.join(f, x)) : [f]));
  assert.deepEqual(tree(server), wanted.filter((f) => !f.split('/').some((x) => x.startsWith('.'))).sort());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(server, 'package.json'))).dependencies && Object.keys(JSON.parse(fs.readFileSync(path.join(server, 'package.json'))).dependencies), ['ws'], 'another component must be copied as well');
  for (const f of tree(server)) {
    const b = fs.readFileSync(path.join(server, f));
    assert.ok(![0xfeedface, 0xfeedfacf, 0xcafebabe, 0xcefaedfe, 0xcffaedfe].includes(b.length > 4 ? b.readUInt32BE(0) : 0), `${f}: a program inside Server breaks the signature`);
    // nodejs-mobile for iOS has no ICU (\p{..} is a syntax error there, Intl is missing) and no JIT (no WebAssembly, and so no fetch)
    if (/\.js$/.test(f) && !f.startsWith('public/')) assert.doesNotMatch(b.toString(), /\\p\{|\bIntl\.|\bWebAssembly\b|(?<![.\w])fetch\(|fatal: *true/, `${f} does not work on the iPhone`);
  }
  const child = spawn(process.execPath, ['--jitless', path.join(server, 'phone-host.js'), '--in=3', '--out=4', `--data=${path.join(r.dir, 'd')}`, `--music=${path.join(r.dir, 'm')}`, '--name=Test'], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let said = '';
  await new Promise((done) => {
    for (const i of [1, 2, 4]) child.stdio[i].on('data', (d) => { said += d; if (/"t":"ready"/.test(said)) done(); });
    child.on('exit', done);
    setTimeout(done, 15000).unref();
  });
  assert.match(said, /"t":"ready"/);
});

test('RoomSync was never started: npm gets ws, or start.command has to', (t) => {
  const never = ({ dir }) => fs.rmSync(path.join(dir, 'RoomSync/node_modules'), { recursive: true });
  const r = install(t, GOOD, '', {}, never);
  assert.equal(r.code, 0, r.out);
  assert.match(r.calls, /npm --prefix .*RoomSync ci --omit=dev --ignore-scripts/);
  assert.ok(fs.existsSync(path.join(r.project, 'Server/node_modules/ws/package.json')));
  const none = install(t, { ...GOOD, npm: [{ rc: 1, out: 'npm error network' }] }, '', {}, never);
  assert.equal(none.code, 1);
  assert.match(none.out, /START ROOMSYNC ON THE MAC FIRST[\s\S]*Double-click start\.command/);
  assert.doesNotMatch(none.calls, /curl|destination/);
});

const UNTRUSTED = { rc: 1, out: 'ERROR: The application failed to launch.\n    Unable to launch dev.roomsync.app.abcde12345 because it has an invalid code signature, inadequate entitlements or its profile has not been explicitly trusted by the user.' };
test('untrusted at the first start: explains, tries again on Return', (t) => {
  const r = install(t, { ...GOOD, launch: [UNTRUSTED, UNTRUSTED, { rc: 0 }] }, '\n\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /VPN & Device Management[\s\S]*DONE/);
  const skipped = install(t, { ...GOOD, launch: [UNTRUSTED] }, 's\n');
  assert.equal(skipped.code, 0);
  assert.match(skipped.out, /INSTALLED: .*Tap its icon[\s\S]*after you trust it/);
});

test('Xcode: missing, licence open, too old', (t) => {
  const missing = install(t, GOOD, '', { ROOMSYNC_APPS: '/nowhere' });
  assert.equal(missing.code, 1);
  assert.match(missing.out, /XCODE IS MISSING/);
  const licence = install(t, { ...GOOD, license: [{ rc: 69 }, { rc: 0 }], firstLaunch: [{ rc: 1 }, { rc: 0 }] }, '\n\n');
  assert.equal(licence.code, 0, licence.out);
  assert.match(licence.out, /licence is not accepted yet/);
  assert.match(install(t, { ...GOOD, xcode: '14.3.1' }).out, /XCODE IS TOO OLD/);
});

test('old permits are put aside for new 7 days, and come back when the build fails', (t) => {
  const permits = 'Library/Developer/Xcode/UserData/Provisioning Profiles';
  const prepare = ({ home }) => {
    fs.mkdirSync(path.join(home, permits), { recursive: true });
    fs.writeFileSync(path.join(home, permits, 'ours.mobileprovision'), Buffer.from('\x30\x82\xff ABCDE12345.dev.roomsync.app.abcde12345 \xfe', 'latin1'));
    fs.writeFileSync(path.join(home, permits, 'extension.mobileprovision'), 'ABCDE12345.dev.roomsync.app.abcde12345.broadcast');
    fs.writeFileSync(path.join(home, permits, 'other.mobileprovision'), 'com.other.app');
  };
  const left = (r) => fs.readdirSync(path.join(r.home, permits)).sort();
  assert.deepEqual(left(install(t, GOOD, '', {}, prepare)), ['other.mobileprovision']);
  assert.deepEqual(left(install(t, { ...GOOD, build: [{ rc: 65, out: 'error: x' }] }, '', {}, prepare)), ['extension.mobileprovision', 'other.mobileprovision', 'ours.mobileprovision']);
});

test('script: syntax, and nothing newer than bash 3.2', () => {
  const file = path.join(IPHONE, COMMAND);
  assert.equal(spawnSync('/bin/bash', ['-n', file]).status, 0);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /declare -A|local -A|mapfile|readarray|\$\{\w+(,,|\^\^)|&>>|\|&|\bcoproc\b|EPOCH(SECONDS|REALTIME)|wait -n|\$\{\w+@/);
  assert.doesNotMatch(text, /sudo|read -[a-z]*s\b/, 'never handles passwords');
  assert.match(text, /^ENGINE_BYTES=51492431\nENGINE_SHA=8c5ca3a0d1e38de7f182a5642593e82593b820efd375a14b3ecafc4bcfee620e$/m);
  assert.doesNotMatch(text, /of 6|--insecure|curl[^\n]* -k/);
  const lint = spawnSync('shellcheck', ['-s', 'bash', file], { encoding: 'utf8' });
  if (!lint.error) assert.equal(lint.status, 0, lint.stdout);
  const helper = path.join(IPHONE, 'Get iPhone log.command');
  assert.equal(spawnSync('/bin/bash', ['-n', helper]).status, 0);
  assert.doesNotMatch(fs.readFileSync(helper, 'utf8'), /declare -A|local -A|mapfile|readarray|\$\{\w+(,,|\^\^)|&>>|\|&|sudo|read -[a-z]*s\b/);
  const lint2 = spawnSync('shellcheck', ['-s', 'bash', '-S', 'warning', helper], { encoding: 'utf8' });
  if (!lint2.error) assert.equal(lint2.status, 0, lint2.stdout);
});

test('project: every file is there and listed, icons fit, no team stored', () => {
  const pbx = fs.readFileSync(PBX, 'utf8');
  const refs = [...pbx.matchAll(/isa = PBXFileReference;\s+lastKnownFileType = [^;]+;\s+(?:name = [^;]+;\s+)?path = "?([^";]+)"?;\s+sourceTree = "<group>";/g)].map((m) => m[1]);
  const listed = ['App', 'Shared', 'Broadcast'].flatMap((f) => tree(path.join(IPHONE, f))).filter((f) => !path.basename(f).startsWith('.'));
  const icons = refs.filter((r) => r.startsWith('AppIcon'));
  assert.deepEqual(refs.filter((r) => !r.startsWith('AppIcon')).sort(), listed.sort());
  assert.equal(icons.length, 4);
  // the engine is linked, embedded and signed; Server is copied as a folder; both come from the installer
  const id = (re) => re.exec(pbx)[1];
  const engine = id(/([0-9A-F]{24}) = \{\s+isa = PBXFileReference;\s+lastKnownFileType = wrapper\.xcframework;\s+name = [^;]+;\s+path = Frameworks\/NodeMobile\.xcframework;\s+sourceTree = SOURCE_ROOT;/);
  const server = id(/([0-9A-F]{24}) = \{\s+isa = PBXFileReference;\s+lastKnownFileType = folder;\s+path = Server;\s+sourceTree = SOURCE_ROOT;/);
  const members = (isa) => [...pbx.matchAll(new RegExp(`isa = ${isa};[^}]*?files = \\(([^)]*)\\)`, 'g'))].flatMap((m) => m[1].match(/\b[0-9A-F]{24}\b/g) || []);
  const builds = (ref) => [...pbx.matchAll(new RegExp(`([0-9A-F]{24}) = \\{\\s+isa = PBXBuildFile;\\s+fileRef = ${ref};([^\\n]*\\n[^\\n]*)`, 'g'))];
  const [linked, embedded] = [members('PBXFrameworksBuildPhase'), members('PBXCopyFilesBuildPhase')].map((m) => builds(engine).find((b) => m.includes(b[1])));
  assert.ok(linked);
  assert.match(embedded[2], /CodeSignOnCopy/);
  assert.match(pbx, /isa = PBXCopyFilesBuildPhase;[^}]*dstSubfolderSpec = 10;/);
  assert.ok(members('PBXResourcesBuildPhase').includes(builds(server)[0][1]));
  assert.doesNotMatch(pbx, /PBXShellScriptBuildPhase/);
  for (const f of ['Frameworks', 'Server']) assert.ok(!fs.existsSync(path.join(IPHONE, f)), `${f} does not belong in this folder`);
  for (const [name, px] of Object.entries({ 'AppIcon60x60@2x.png': 120, 'AppIcon60x60@3x.png': 180, 'AppIcon76x76@2x~ipad.png': 152, 'AppIcon83.5x83.5@2x~ipad.png': 167 })) {
    assert.ok(icons.includes(name));
    const png = fs.readFileSync(path.join(IPHONE, 'Icons', name));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[25]], [px, px, 2], `${name}: size, and colour without alpha`);
  }
  assert.equal(count(pbx, 'DEVELOPMENT_TEAM = "";'), 4);
  assert.equal(count(pbx, 'IPHONEOS_DEPLOYMENT_TARGET = 16.4;'), 2);
  assert.match(fs.readFileSync(path.join(IPHONE, COMMAND), 'utf8'), /^MIN_IOS=16\.4 /m);
  const target = /([0-9A-F]{24}) = \{\s+isa = PBXNativeTarget;/.exec(pbx)[1];
  assert.ok(fs.readFileSync(path.join(PROJECT, 'xcshareddata/xcschemes/RoomSync.xcscheme'), 'utf8').includes(`BlueprintIdentifier="${target}"`));
});

test('generator: the extension inside the app, each with its own files, frameworks and name', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = () => spawnSync('python3', [path.join(dir, 'make-project.py')], { encoding: 'utf8' });
  const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };
  const plist = (version) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>${version}</string></dict></plist>\n`;
  fs.copyFileSync(path.join(IPHONE, 'make-project.py'), path.join(dir, 'make-project.py'));
  fs.cpSync(path.join(IPHONE, 'Icons'), path.join(dir, 'Icons'), { recursive: true });
  write('App/Info.plist', plist('1'));
  write('App/main.m', '#import <UIKit/UIKit.h>\n#import <ScreenCaptureKit/ScreenCaptureKit.h>\n');
  const first = make();
  if (first.error) { t.diagnostic('no python3'); return; }
  assert.equal(first.status, 0, first.stderr);
  const read = () => fs.readFileSync(path.join(dir, 'RoomSync.xcodeproj/project.pbxproj'), 'utf8');
  assert.doesNotMatch(read(), /Broadcast|ReplayKit|PBXTargetDependency/);

  write('Shared/RSSource.m', '#import <Foundation/Foundation.h>\n');
  write('Broadcast/RSBroadcast.m', '#import <ReplayKit/ReplayKit.h>\n#import <CoreMedia/CoreMedia.h>\n');
  write('Broadcast/Info.plist', plist('2'));
  const other = make();
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Broadcast\/Info\.plist: CFBundleVersion is 2, but must be 1/);
  write('Broadcast/Info.plist', plist('$(CURRENT_PROJECT_VERSION)'));
  assert.equal(make().status, 0);

  const objects = {};
  for (const m of read().matchAll(/^\t\t([0-9A-F]{24}) = \{\n([\s\S]*?)^\t\t\};/gm)) objects[m[1]] = m[2];
  const all = (isa) => Object.entries(objects).filter(([, o]) => o.includes(`isa = ${isa};`));
  const ids = (o, field) => (new RegExp(`${field} = \\(([^)]*)\\)`).exec(o)[1].match(/\b[0-9A-F]{24}\b/g) || []);
  const one = (o, field) => new RegExp(`${field} = "?([^;"]*)"?;`).exec(o)?.[1];
  const target = (name) => all('PBXNativeTarget').find(([, o]) => one(o, 'name') === name);
  const phase = (name, isa, folder) => ids(target(name)[1], 'buildPhases').map((p) => objects[p]).find((o) => o.includes(`isa = ${isa};`) && (!folder || one(o, 'dstSubfolderSpec') === folder));
  const inside = (o) => ids(o, 'files').map((b) => path.basename(one(objects[one(objects[b], 'fileRef')], 'path')) + (/Weak|CodeSignOnCopy/.exec(objects[b])?.[0] || '')).sort();
  assert.deepEqual(inside(phase('RoomSync', 'PBXSourcesBuildPhase')), ['RSSource.m', 'main.m']);
  assert.deepEqual(inside(phase('RoomSyncBroadcast', 'PBXSourcesBuildPhase')), ['RSBroadcast.m', 'RSSource.m']);
  assert.deepEqual(inside(phase('RoomSync', 'PBXFrameworksBuildPhase')), ['Foundation.framework', 'NodeMobile.xcframework', 'ReplayKit.framework', 'ScreenCaptureKit.frameworkWeak', 'UIKit.framework']);
  assert.deepEqual(inside(phase('RoomSyncBroadcast', 'PBXFrameworksBuildPhase')), ['CoreMedia.framework', 'Foundation.framework', 'ReplayKit.framework']);
  assert.deepEqual(inside(phase('RoomSyncBroadcast', 'PBXResourcesBuildPhase')), []);
  assert.deepEqual(inside(phase('RoomSync', 'PBXCopyFilesBuildPhase', '13')), ['RoomSyncBroadcast.appexCodeSignOnCopy']);
  assert.deepEqual(inside(phase('RoomSync', 'PBXCopyFilesBuildPhase', '10')), ['NodeMobile.xcframeworkCodeSignOnCopy']);
  assert.equal(one(target('RoomSyncBroadcast')[1], 'productType'), 'com.apple.product-type.app-extension');
  assert.equal(one(objects[ids(target('RoomSync')[1], 'dependencies')[0]], 'target'), target('RoomSyncBroadcast')[0]);
  const settings = (name) => ids(objects[one(target(name)[1], 'buildConfigurationList')], 'buildConfigurations').map((c) => objects[c]);
  for (const s of settings('RoomSyncBroadcast')) {
    assert.match(s, /APPLICATION_EXTENSION_API_ONLY = YES;/);
    assert.match(s, /SKIP_INSTALL = YES;/);
    assert.match(s, /INFOPLIST_FILE = Broadcast\/Info\.plist;/);
  }
  for (const key of ['MARKETING_VERSION', 'CURRENT_PROJECT_VERSION', 'CODE_SIGN_STYLE']) assert.equal(new Set([...settings('RoomSync'), ...settings('RoomSyncBroadcast')].map((s) => one(s, key))).size, 1, key);
  assert.equal(one(settings('RoomSyncBroadcast')[0], 'PRODUCT_BUNDLE_IDENTIFIER'), `${one(settings('RoomSync')[0], 'PRODUCT_BUNDLE_IDENTIFIER')}.broadcast`);
  const scheme = fs.readFileSync(path.join(dir, 'RoomSync.xcodeproj/xcshareddata/xcschemes/RoomSync.xcscheme'), 'utf8');
  for (const name of ['RoomSync', 'RoomSyncBroadcast']) assert.match(scheme, new RegExp(`<BuildActionEntry[^>]*>\\s*<BuildableReference [^>]*BlueprintIdentifier="${target(name)[0]}"`));

  // the App Group: one name for the whole project, and a file with it for each part, or for none
  assert.match(objects[ids(objects[one(all('PBXProject')[0][1], 'buildConfigurationList')], 'buildConfigurations')[0]], /RS_APP_GROUP = "group\.dev\.roomsync\.app\.\$\(DEVELOPMENT_TEAM:lower\)";/);
  assert.doesNotMatch(read(), /CODE_SIGN_ENTITLEMENTS/);
  write('App/RoomSync.entitlements', plist('1'));
  assert.match(make().stderr, /must both have an \.entitlements file/);
  write('Broadcast/RoomSyncBroadcast.entitlements', plist('1'));
  assert.equal(make().status, 0);
  assert.equal(count(read(), 'CODE_SIGN_ENTITLEMENTS = App/RoomSync\\.entitlements;'), 2);
  assert.equal(count(read(), 'CODE_SIGN_ENTITLEMENTS = Broadcast/RoomSyncBroadcast\\.entitlements;'), 2);

  write('Shared/RSSource.m', '#import <ScreenCaptureKit/ScreenCaptureKit.h>\n');
  assert.match(make().stderr, /ScreenCaptureKit belongs in App\/ only/);
});

test('Broadcast/Info.plist: what iOS wants of a broadcast extension', () => {
  const text = fs.readFileSync(path.join(IPHONE, 'Broadcast/Info.plist'), 'utf8');
  const value = (key) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text)?.[1];
  assert.equal(value('NSExtensionPointIdentifier'), 'com.apple.broadcast-services-upload');
  assert.equal(value('NSExtensionPrincipalClass'), 'RSBroadcast');
  assert.equal(value('RPBroadcastProcessMode'), 'RPBroadcastProcessModeSampleBuffer');
  assert.equal(value('CFBundleIdentifier'), '$(PRODUCT_BUNDLE_IDENTIFIER)');
  assert.match(value('CFBundlePackageType'), /^(XPC!|\$\(PRODUCT_BUNDLE_PACKAGE_TYPE\))$/);
  const app = fs.readFileSync(path.join(IPHONE, 'App/Info.plist'), 'utf8');
  assert.match(app, /<key>UIBackgroundModes<\/key>\s*<array>(?=[^/]*[\s\S]*?<\/array>)[\s\S]*?<string>screen-capture<\/string>[\s\S]*?<\/array>/, 'iOS 27 stops the capture in the background without it');
});
