// Exercises Model.js outside QML: node test/model-test.js
const fs = require('fs')
const src = fs.readFileSync(__dirname + '/../Model.js', 'utf8')
const M = {}
new Function('exports', src + '\nObject.assign(exports,{fetchScript,pyStr,expandHome,normalize,rates,render,downRows,upRows,summary,renderError,rateLabel,uptimeLabel,logHeader,logLine,logStatusLine,worstSnrChannel,sumUncorr,csvField,fileUrlToPath});')(M)

let failures = 0
function check(what, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures += 1
  console.log((ok ? 'ok   ' : 'FAIL ') + what + ' -> ' + JSON.stringify(got)
    + (ok ? '' : '  (expected ' + JSON.stringify(want) + ')'))
}

const cfg = {
  host: '192.168.100.1', user: 'admin', passwordFile: '~/.config/omarchy/modem-password',
  label: '', vertical: false,
  snrWarn: 33, snrCrit: 31, uncorrRateWarn: 5, uncorrRateCrit: 50,
  dsPowerWarn: 7, dsPowerCrit: 10, usPowerWarn: 50, usPowerCrit: 52, usPowerFloor: 30
}

// XMO-shaped raw payloads, mirroring the real modem's field names.
const dch = (ChannelID, Frequency, PowerLevel, SNR, corr, uncorr, lock) =>
  ({ ChannelID, Frequency, PowerLevel, SNR, Modulation: 'Qam256', LockStatus: lock !== false,
     UnerroredCodewords: 1500000000, CorrectableCodewords: corr, UncorrectableCodewords: uncorr })
const uch = (ChannelID, Frequency, PowerLevel, Modulation) =>
  ({ ChannelID, Frequency, PowerLevel, Modulation })

const healthy = { ok: true, status: 'OPERATIONAL', uptime: 223080,
  down: [ dch(1, 261e6, -0.2, 42, 1000, 2000), dch(2, 267e6, 0.0, 40, 1000, 2000),
          dch(8, 303e6, 0.1, 38, 900, 1500) ],
  up: [ uch(1, 59.5e6, 45.3, 'atdma'), uch(2, 52.5e6, 45.8, 'atdma'),
        uch(17, 62.8e6, 95.0, 'ofdma') ] }

const degraded = { ok: true, status: 'OPERATIONAL', uptime: 223200,
  down: [ dch(1, 261e6, -0.2, 42, 1000, 2000), dch(2, 267e6, 0.0, 40, 1000, 2000),
          dch(11, 321e6, 0.0, 30, 61000000, 8300000) ],  // the cliff channel
  up: [ uch(1, 59.5e6, 45.3, 'atdma'), uch(17, 62.8e6, 95.0, 'ofdma') ] }

// --- normalization ---
const nh = M.normalize(healthy)
check('normalize: 3 down channels', nh.down.length, 3)
check('normalize: ofdma flagged', M.normalize(healthy).up[2].ofdma, true)
check('normalize: bad payload -> null', M.normalize({ ok: false }), null)

// --- severity ---
check('healthy is level 0', M.render(nh, null, 0, cfg).level, 0)
check('degraded SNR 30 is level 2', M.render(M.normalize(degraded), null, 0, cfg).level, 2)

// --- rate across two polls: ch11 uncorr jumps by 90000 over 90s -> 1000/s ---
const p1 = M.normalize({ ok: true, status: 'OPERATIONAL', uptime: 223000,
  down: [ dch(11, 321e6, 0.0, 30, 0, 1000000) ], up: [] })
const p2 = M.normalize({ ok: true, status: 'OPERATIONAL', uptime: 223090,
  down: [ dch(11, 321e6, 0.0, 30, 0, 1090000) ], up: [] })
const rt = M.rates(p2, p1, 90)
check('rate ch11 = 1000/s', Math.round(rt.byCh[11]), 1000)
check('rate total present', rt.total !== null, true)
check('rate: no prev -> total null', M.rates(p2, null, 0).total, null)
check('rate: counter reset -> skipped', Object.keys(M.rates(p1, p2, 90).byCh).length, 0)

// --- labels ---
check('rateLabel 0', M.rateLabel(0), '0')
check('rateLabel 1134 -> 1.1k', M.rateLabel(1134), '1.1k')
check('rateLabel null -> dash', M.rateLabel(null), '–')
check('uptime 223080s', M.uptimeLabel(223080), '2d 13h')

// --- panel rows ---
check('downRows count', M.downRows(M.normalize(degraded), null, 0, cfg).length, 3)
check('upRows ofdma power hidden', M.upRows(M.normalize(healthy), cfg)[2].power, '—')

// --- errors ---
check('no host -> setup, level 0', M.renderError(0, '', { host: '', passwordFile: 'x' }).level, 0)
check('auth error -> level 2', M.renderError(91, 'auth', cfg).level, 2)

// --- fetch script embeds config as python literals and reads pw from file ---
const fs2 = M.fetchScript('192.168.100.1', 'admin', '/home/x/.config/omarchy/modem-password', 10)
check('fetchScript embeds host', /HOST="192\.168\.100\.1"/.test(fs2), true)
check('fetchScript reads pw file, not argv', /open\(PWFILE\)/.test(fs2), true)
check('fetchScript uses sha512', /sha512/.test(fs2), true)
check('fetchScript probes REST before XMO',
  fs2.indexOf('/api/v1/login-params') >= 0 && fs2.indexOf('/api/v1/login-params') < fs2.indexOf('/cgi/json-req'), true)

// --- REST (F@st 3896) payload: the fetch script emits XMO field names, but
// numbers parsed out of unit strings and ids/codewords left as strings ---
const restPayload = { ok: true, api: 'rest', status: 'OPERATIONAL', uptime: '3600',
  down: [
    { ChannelID: '1', Frequency: 602e6, PowerLevel: 2.2, SNR: 43.7, CorrectableCodewords: '10', UncorrectableCodewords: '3', Modulation: '256QAM', LockStatus: true },
    { ChannelID: '33', Frequency: 1.1e9, PowerLevel: -1.5, SNR: null, CorrectableCodewords: '0', UncorrectableCodewords: '0', Modulation: 'OFDM', LockStatus: false }],
  up: [{ ChannelID: '2', Frequency: 30.8e6, PowerLevel: 44.5, Modulation: '64QAM' }] }
const rn = M.normalize(restPayload)
check('rest: string ids/counters become numbers', [rn.down[0].ch, rn.down[0].uncorr, rn.uptimeSec], [1, 3, 3600])
check('rest: SNR-less channel is unlocked', rn.down[1].lock, false)
check('rest: worst SNR ignores unlocked', M.worstSnr ? M.worstSnr(rn) : M.summary(rn, null, 0, cfg).worstSnr, 43.7)

// --- CSV logging (cumulative-counter schema) ---
const HDR = M.logHeader()
check('log header column count', HDR.split(',').length, 8)
// worst-SNR channel is instantaneous and names a real channel
check('worstSnrChannel picks ch11@30', M.worstSnrChannel(M.normalize(degraded)), { snr: 30, ch: 11 })
// sum of cumulative uncorrectable across channels: 2000+2000+8300000
check('sumUncorr', M.sumUncorr(M.normalize(degraded)), 8304000)
const l1 = M.logLine(M.normalize(degraded), '2026-09-10T12:00:00.000Z')
check('logLine col count matches header', l1.split(',').length, HDR.split(',').length)
check('logLine timestamp', l1.split(',')[0], '2026-09-10T12:00:00.000Z')
check('logLine worst_snr_db = 30', l1.split(',')[5], '30')
check('logLine worst_snr_ch = 11', l1.split(',')[6], '11')
check('logLine uncorr_total raw (not rounded rate)', l1.split(',')[7], '8304000')
check('logLine no data -> empty', M.logLine(null), '')
// healthy row still names the worst-SNR channel, never "ch1 at rate 0"
const lh = M.logLine(nh, '2026-09-10T12:00:00.000Z')
check('healthy worst_snr_ch is the low-SNR one (ch8@38)', lh.split(',')[6], '8')
// failure paths write a status row with empty metrics
const ls = M.logStatusLine('UNREACHABLE', '2026-09-10T12:00:00.000Z')
check('status row col count', ls.split(',').length, 8)
check('status row carries status', ls.split(',')[1], 'UNREACHABLE')
check('status row metrics blank', ls.split(',').slice(2).join(''), '')
// CSV quoting covers CR as well as comma/quote/newline
check('csvField quotes CR', M.csvField('a\rb'), '"a\rb"')
check('csvField quotes comma', M.csvField('a,b'), '"a,b"')

// --- file url -> path ---
check('fileUrlToPath strips scheme', M.fileUrlToPath('file:///home/x/report.py'), '/home/x/report.py')
check('fileUrlToPath decodes spaces', M.fileUrlToPath('file:///home/a%20b/r.py'), '/home/a b/r.py')

// --- readable dumps ---
function show(title, cur, prev, dt) {
  const r = M.render(cur, prev, dt, cfg)
  console.log('\n=== ' + title + '  [level ' + r.level + ']  bar: ' + JSON.stringify(r.text))
  console.log(r.tooltip)
}
show('healthy', nh, null, 0)
show('degraded, live rate', p2, p1, 90)

console.log('\n' + (failures ? failures + ' FAILURE(S)' : 'all checks passed'))
process.exit(failures ? 1 : 0)
