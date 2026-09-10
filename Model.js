// Pure helpers for the Cable Modem bar widget: XMO fetch-script construction,
// DOCSIS response normalization, per-poll error-rate computation, and
// label/tooltip/panel rendering. Kept out of the QML so the rules are readable
// on their own and can be exercised with plain node (see test/model-test.js).
//
// The modem is a Sagemcom (FAST3890V3 and relatives) speaking the XMO JSON API
// at http://<host>/cgi/json-req. Unlike a stateless GraphQL POST, XMO auth is
// two-phase: logIn returns a session-id and nonce, then every request carries a
// SHA-512 digest chain over them. That whole exchange runs in the python fetch
// script this file emits; the QML just runs it and hands the JSON back here.

// Nerd Font glyphs as surrogate pairs so the source stays ASCII and does not
// depend on \u{...} support in the shell's JS engine.
var ICON_SIGNAL = "󰞂"  // U+F0782 nf-md-signal
var ICON_ALERT  = "󰀦"  // U+F0026 nf-md-alert

// ---------------------------------------------------------------------------
// Fetch script. Model emits a self-contained python3 program; the QML runs it
// as ["python3","-c",script], so the text is a single argv element and needs no
// shell quoting — only valid python. The password is read from its file by the
// script at runtime, so it never reaches argv or the process table.
// ---------------------------------------------------------------------------

// A python string literal for an arbitrary value. JSON is a subset of python
// literal syntax for strings, so json-encoding yields a safe "..." with all
// quotes and backslashes escaped.
function pyStr(value) {
  return JSON.stringify(String(value === undefined || value === null ? "" : value))
}

// Exit codes the script uses, mirrored by renderError():
//   90  password file missing / unreadable / empty
//   91  modem rejected the credentials (auth error)  -> caller must STOP polling
//    7  modem unreachable (connection/timeout)
function fetchScript(host, user, passwordFile, timeoutSec) {
  var to = Math.max(2, timeoutSec | 0)
  // Assembled line-by-line to stay legible; every runtime value is embedded as
  // a python literal via pyStr().
  return [
    "import hashlib,json,random,urllib.request,urllib.parse,sys",
    "HOST=" + pyStr(host) + ";USER=" + pyStr(user) + ";PWFILE=" + pyStr(passwordFile),
    "def H(s):return hashlib.sha512(s.encode()).hexdigest()",
    "try:",
    "  pw=open(PWFILE).read().strip()",
    "except Exception:",
    "  sys.stderr.write('no-password');sys.exit(90)",
    "if not pw:",
    "  sys.stderr.write('empty-password');sys.exit(90)",
    "URL='http://%s/cgi/json-req'%HOST",
    "S={'id':0,'nonce':'','rid':0}",
    "def post(actions):",
    "  S['rid']+=1;cn=random.randint(1,2**31-1)",
    "  ha1=H('%s:%s:%s'%(USER,S['nonce'],H(pw)))",
    "  ak=H('%s:%d:%d:JSON:/cgi/json-req'%(ha1,S['rid'],cn))",
    "  body={'request':{'id':S['rid'],'session-id':S['id'],'priority':True,'actions':actions,'cnonce':cn,'auth-key':ak}}",
    "  data=urllib.parse.urlencode({'req':json.dumps(body)}).encode()",
    "  req=urllib.request.Request(URL,data=data,headers={'Content-Type':'application/x-www-form-urlencoded'})",
    "  return json.loads(urllib.request.urlopen(req,timeout=" + to + ").read().decode('utf-8','replace'))",
    "lp={'user':USER,'persistent':'true','session-options':{'nss':[{'name':'gtw','uri':'http://sagemcom.com/gateway-data'}],'language':'ident','context-flags':{'get-content-name':True,'local-time':True},'capability-depth':2,'capability-flags':{'name':True,'default-value':False,'restriction':True,'description':False},'time-format':'ISO_8601'}}",
    "try:",
    "  r=post([{'id':0,'method':'logIn','parameters':lp}])",
    "except Exception as e:",
    "  sys.stderr.write('unreachable: %s'%e);sys.exit(7)",
    "rep=r.get('reply',{}) if isinstance(r,dict) else {}",
    "try:",
    "  p=rep['actions'][0]['callbacks'][0]['parameters']",
    "  S['id']=p.get('id',p.get('session-id',0));S['nonce']=str(p.get('nonce',''))",
    "except Exception:",
    "  err=rep.get('actions',[{}])[0].get('error',rep.get('error',{})) if isinstance(rep,dict) else {}",
    "  sys.stderr.write('auth: %s'%json.dumps(err));sys.exit(91)",
    "def getv(xp):",
    "  try:",
    "    r=post([{'id':0,'method':'getValue','xpath':xp,'options':{}}])",
    "    return r['reply']['actions'][0]['callbacks'][0]['parameters']['value']",
    "  except Exception:",
    "    return None",
    "out={'ok':True,'status':getv('Device/Docsis/CableModem/Status'),'uptime':getv('Device/DeviceInfo/UpTime'),'down':getv('Device/Docsis/CableModem/Downstreams') or [],'up':getv('Device/Docsis/CableModem/Upstreams') or []}",
    "sys.stdout.write(json.dumps(out))"
  ].join("\n")
}

function expandHome(path, home) {
  var p = String(path || "")
  if (!home) return p
  if (p === "~") return home
  if (p.slice(0, 2) === "~/") return home + p.slice(1)
  return p
}

// Qt.resolvedUrl() hands back a file:// URL; the shell needs a plain path.
// Strips the scheme and decodes the few percent-escapes a path can carry.
function fileUrlToPath(url) {
  var p = String(url || "").replace(/^file:\/\//, "")
  try { return decodeURIComponent(p) } catch (e) { return p }
}

// ---------------------------------------------------------------------------
// Normalization. Turns the raw XMO reply into flat channel arrays with stable
// field names, so the rest of the file (and the tests) never touch XMO's
// PascalCase or its nesting.
// ---------------------------------------------------------------------------

function num(v) { var n = Number(v); return isFinite(n) ? n : 0 }

function normalize(payload) {
  if (!payload || !payload.ok) return null
  var down = []
  var dl = payload.down || []
  for (var i = 0; i < dl.length; i++) {
    var c = dl[i]
    down.push({
      ch: num(c.ChannelID),
      freq: num(c.Frequency),
      power: num(c.PowerLevel),
      snr: num(c.SNR),
      corr: num(c.CorrectableCodewords),
      uncorr: num(c.UncorrectableCodewords),
      unerr: num(c.UnerroredCodewords),
      lock: c.LockStatus !== false,
      mod: String(c.Modulation || "")
    })
  }
  var up = []
  var ul = payload.up || []
  for (var j = 0; j < ul.length; j++) {
    var u = ul[j]
    var mod = String(u.Modulation || "")
    up.push({
      ch: num(u.ChannelID),
      freq: num(u.Frequency),
      power: num(u.PowerLevel),
      mod: mod,
      // OFDMA power on this firmware is reported in a different scale and reads
      // ~95 dBmV, which is not a real level. Mark it so rendering never alarms
      // on it — only the ATDMA channels carry a trustworthy power number.
      ofdma: /ofdma/i.test(mod)
    })
  }
  return {
    status: String(payload.status || "UNKNOWN"),
    uptimeSec: num(payload.uptime),
    down: down,
    up: up
  }
}

// Per-channel uncorrectable codewords per second, from the delta between this
// snapshot and the previous one. Counters are cumulative and reset on a modem
// reboot, so a negative delta (or a shrunk channel list) is treated as "no
// rate yet" rather than a huge negative. Returns a map keyed by channel id and
// the summed total; rate is null when there is no usable previous sample.
function rates(cur, prev, dtSec) {
  var out = { byCh: {}, total: null, dt: dtSec }
  if (!cur) return out
  if (!prev || !(dtSec > 0)) return out
  var prevByCh = {}
  for (var i = 0; i < prev.down.length; i++) prevByCh[prev.down[i].ch] = prev.down[i]
  var total = 0, any = false
  for (var j = 0; j < cur.down.length; j++) {
    var c = cur.down[j]
    var p = prevByCh[c.ch]
    if (!p) continue
    var d = c.uncorr - p.uncorr
    if (d < 0) continue          // counter reset: skip this channel this cycle
    var r = d / dtSec
    out.byCh[c.ch] = r
    total += r
    any = true
  }
  out.total = any ? total : null
  return out
}

// ---------------------------------------------------------------------------
// Thresholds and severity. level: 0 ok, 1 warning, 2 critical.
// ---------------------------------------------------------------------------

// A downstream channel's own severity, from SNR, live error rate, lock, and
// receive power. `rate` may be null (no delta yet), which contributes nothing.
function downLevel(c, rate, cfg) {
  var lvl = 0
  if (!c.lock) return 2
  if (c.snr <= cfg.snrCrit) lvl = 2
  else if (c.snr <= cfg.snrWarn && lvl < 1) lvl = 1
  if (rate !== null && rate !== undefined) {
    if (rate >= cfg.uncorrRateCrit) lvl = 2
    else if (rate >= cfg.uncorrRateWarn && lvl < 1) lvl = 1
  }
  if (Math.abs(c.power) >= cfg.dsPowerCrit) lvl = 2
  else if (Math.abs(c.power) >= cfg.dsPowerWarn && lvl < 1) lvl = 1
  return lvl
}

// Upstream severity from ATDMA transmit power only; OFDMA power is not trusted.
function upLevel(u, cfg) {
  if (u.ofdma) return 0
  if (u.power >= cfg.usPowerCrit || u.power <= cfg.usPowerFloor) return 2
  if (u.power >= cfg.usPowerWarn) return 1
  return 0
}

// Worst (lowest) SNR among locked downstream channels — the number that best
// predicts a channel dropping below the demod cliff.
function worstSnr(cur) {
  var w = null
  for (var i = 0; i < cur.down.length; i++) {
    var c = cur.down[i]
    if (!c.lock) continue
    if (w === null || c.snr < w) w = c.snr
  }
  return w
}

function lockedCount(cur) {
  var n = 0
  for (var i = 0; i < cur.down.length; i++) if (cur.down[i].lock) n += 1
  return n
}

// Compact rate for the bar: 0 -> "0", 1134 -> "1.1k", 52000 -> "52k".
function rateLabel(r) {
  if (r === null || r === undefined) return "–"   // en dash: no sample yet
  var n = Number(r)
  if (!isFinite(n) || n < 0.5) return "0"
  if (n < 1000) return String(Math.round(n))
  n /= 1000
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + "k"
}

function uptimeLabel(sec) {
  var s = Number(sec || 0)
  if (s <= 0) return "?"
  var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60)
  if (d > 0) return d + "d " + h + "h"
  if (h > 0) return h + "h " + m + "m"
  return m + "m"
}

// ---------------------------------------------------------------------------
// Bar label: { level, text, tooltip }.
// ---------------------------------------------------------------------------

function render(cur, prev, dtSec, cfg) {
  if (!cur) return { level: 2, text: ICON_ALERT + " modem", tooltip: "Cable modem: no data" }

  var rt = rates(cur, prev, dtSec)
  var level = 0
  var problems = []
  function raise(to, why) { if (to > level) level = to; if (why) problems.push(why) }

  if (cur.status && cur.status.toUpperCase() !== "OPERATIONAL")
    raise(2, "Modem " + cur.status.toLowerCase())

  for (var i = 0; i < cur.down.length; i++) {
    var c = cur.down[i]
    var r = rt.byCh[c.ch]
    var l = downLevel(c, (r === undefined ? null : r), cfg)
    if (l === 2) raise(2, "ch" + c.ch + " @" + Math.round(c.freq / 1e6) + "MHz "
      + (!c.lock ? "unlocked" : c.snr + "dB" + (r >= cfg.uncorrRateWarn ? " " + rateLabel(r) + "/s" : "")))
    else if (l === 1) raise(1, "ch" + c.ch + " " + c.snr + "dB")
  }
  for (var j = 0; j < cur.up.length; j++) {
    var u = cur.up[j]
    if (upLevel(u, cfg) === 2) raise(2, "up ch" + u.ch + " " + u.power.toFixed(0) + "dBmV")
    else if (upLevel(u, cfg) === 1) raise(1, "up ch" + u.ch + " " + u.power.toFixed(0) + "dBmV")
  }

  var w = worstSnr(cur)
  var parts = []
  if (cfg.label) parts.push(cfg.label)
  parts.push((w === null ? "?" : w) + "dB")
  parts.push(rateLabel(rt.total) + "/s")
  var icon = level === 2 ? ICON_ALERT : ICON_SIGNAL
  var text = cfg.vertical ? icon : (icon + " " + parts.join(" ")).trim()

  return { level: level, text: text, tooltip: tooltip(cur, rt, problems, cfg) }
}

function pad(s, w) { s = String(s); while (s.length < w) s += " "; return s }

function tooltip(cur, rt, problems, cfg) {
  var lines = []
  var who = cfg.label || String(cfg.host || "modem")
  lines.push(who + " — " + cur.status.toLowerCase()
    + ", up " + uptimeLabel(cur.uptimeSec)
    + ", " + lockedCount(cur) + "/" + cur.down.length + " ch locked")
  var w = worstSnr(cur)
  lines.push("worst SNR " + (w === null ? "?" : w) + " dB"
    + (rt.total !== null ? ", " + rateLabel(rt.total) + " uncorrectable/s" : ""))
  lines.push("")
  lines.push(pad("Ch", 4) + pad("MHz", 6) + pad("dBmV", 6) + pad("SNR", 5) + "uncorr/s")
  for (var i = 0; i < cur.down.length; i++) {
    var c = cur.down[i]
    var r = rt.byCh[c.ch]
    lines.push(pad(c.ch, 4) + pad(Math.round(c.freq / 1e6), 6) + pad(c.power.toFixed(1), 6)
      + pad(c.lock ? c.snr : "LOCK", 5) + (r === undefined ? "–" : rateLabel(r)))
  }
  if (problems.length) { lines.push(""); lines.push("⚠ " + problems.slice(0, 4).join("; ")) }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Structured views for the popup panel.
// ---------------------------------------------------------------------------

// One row per downstream channel, colored by its own severity.
function downRows(cur, prev, dtSec, cfg) {
  var rows = []
  if (!cur) return rows
  var rt = rates(cur, prev, dtSec)
  for (var i = 0; i < cur.down.length; i++) {
    var c = cur.down[i]
    var r = rt.byCh[c.ch]
    rows.push({
      ch: c.ch,
      freq: Math.round(c.freq / 1e6),
      power: c.power.toFixed(1),
      snr: c.lock ? String(c.snr) : "—",
      rate: (r === undefined ? "–" : rateLabel(r)),
      level: downLevel(c, (r === undefined ? null : r), cfg)
    })
  }
  return rows
}

// Upstream rows; OFDMA power is shown but flagged so its odd value reads as
// "not measured here" rather than a fault.
function upRows(cur, cfg) {
  var rows = []
  if (!cur) return rows
  for (var i = 0; i < cur.up.length; i++) {
    var u = cur.up[i]
    rows.push({
      ch: u.ch,
      freq: Math.round(u.freq / 1e6),
      power: u.ofdma ? "—" : u.power.toFixed(1),
      mod: u.mod || "",
      level: upLevel(u, cfg)
    })
  }
  return rows
}

// Header summary line for the panel.
function summary(cur, prev, dtSec, cfg) {
  if (!cur) return null
  var rt = rates(cur, prev, dtSec)
  return {
    status: cur.status,
    uptime: uptimeLabel(cur.uptimeSec),
    locked: lockedCount(cur),
    total: cur.down.length,
    worstSnr: worstSnr(cur),
    rate: rt.total === null ? "–" : rateLabel(rt.total)
  }
}

// ---------------------------------------------------------------------------
// CSV logging. One row per poll appended to the configured file, so an
// intermittent fault leaves a timestamped trail.
//
// Two deliberate choices make the log trustworthy under stress:
//  - It records the RAW cumulative uncorrectable counter, not a pre-divided
//    rate. Nothing is rounded away (a 0.5/s trickle is preserved), a modem
//    reboot is visible as the counter dropping, and the reader can re-derive
//    the rate over any window. report.py differences consecutive rows.
//  - worst_snr_db / worst_snr_ch are instantaneous (no differencing), so they
//    are correct on the very first sample and name a real channel only when
//    there is one — never "channel 1 at rate 0".
// A failed poll still writes a row via logStatusLine(), so gaps in the trail
// mean "widget was down", never "modem was fine".
// ---------------------------------------------------------------------------

function csvField(v) {
  var s = String(v === undefined || v === null ? "" : v)
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

function logHeader() {
  return "timestamp,status,uptime_s,locked,channels,worst_snr_db,worst_snr_ch,uncorr_total"
}

// The locked downstream channel with the lowest SNR, as { snr, ch }, or null.
function worstSnrChannel(cur) {
  var best = null
  for (var i = 0; i < cur.down.length; i++) {
    var c = cur.down[i]
    if (!c.lock) continue
    if (best === null || c.snr < best.snr) best = { snr: c.snr, ch: c.ch }
  }
  return best
}

// Sum of cumulative uncorrectable codewords across all downstream channels.
function sumUncorr(cur) {
  var t = 0
  for (var i = 0; i < cur.down.length; i++) t += cur.down[i].uncorr
  return t
}

function csvRow(fields) {
  var out = []
  for (var i = 0; i < fields.length; i++) out.push(csvField(fields[i]))
  return out.join(",")
}

// A CSV row for a successful poll, or "" when there is no data. `nowIso` is
// injectable for testing; it defaults to the wall clock.
function logLine(cur, nowIso) {
  if (!cur) return ""
  var wc = worstSnrChannel(cur)
  return csvRow([
    nowIso || new Date().toISOString(),
    cur.status,
    cur.uptimeSec,
    lockedCount(cur),
    cur.down.length,
    (wc ? wc.snr : ""),
    (wc ? wc.ch : ""),
    sumUncorr(cur)
  ])
}

// A CSV row for a failed poll: the status column carries the failure kind
// (UNREACHABLE / PARSE_ERROR / NO_DATA) and every metric column is blank, so a
// gap in the trail is never mistaken for a healthy modem.
function logStatusLine(status, nowIso) {
  return csvRow([nowIso || new Date().toISOString(), status, "", "", "", "", "", ""])
}

// ---------------------------------------------------------------------------
// Error rendering, same { level, text, tooltip } shape as a good poll.
// ---------------------------------------------------------------------------

// exitCode mirrors fetchScript(): 90 password, 91 auth, 7 unreachable, other.
// The auth case is special: the caller must stop auto-polling on it, since the
// modem locks the account after repeated failed logins.
function renderError(exitCode, stderr, cfg) {
  var detail = String(stderr || "").trim().split("\n").slice(-2).join("\n")
  if (!cfg.host) {
    return { level: 0, text: ICON_SIGNAL + " setup",
      tooltip: "Cable modem widget is not configured.\n\nSet `host` (e.g. 192.168.100.1) on the widget in\n~/.config/omarchy/shell.json, and put the modem\npassword in " + cfg.passwordFile + "." }
  }
  if (exitCode === 90) {
    return { level: 2, text: ICON_ALERT + " pw",
      tooltip: "Cannot read the modem password.\n\nExpected it in " + cfg.passwordFile + " (chmod 600)." }
  }
  if (exitCode === 91) {
    return { level: 2, text: ICON_ALERT + " auth",
      tooltip: "Modem " + cfg.host + " rejected the credentials.\n\nAuto-refresh is paused so repeated logins do not lock\nthe modem. Fix user/password, then middle-click to retry."
        + (detail ? "\n\n" + detail : "") }
  }
  return { level: 2, text: ICON_ALERT + " offline",
    tooltip: "Cable modem " + cfg.host + " unreachable (exit " + exitCode + ")"
      + (detail ? "\n\n" + detail : "") }
}

function renderApiError(message, cfg) {
  return { level: 2, text: ICON_ALERT + " api",
    tooltip: "Modem " + cfg.host + " returned an unreadable response.\n\n" + message }
}
