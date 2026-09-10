#!/usr/bin/env python3
"""Render the cable-modem CSV log as a self-contained HTML report with charts.

Usage: report.py <log.csv> <out.html>

Reads the per-poll log written by the widget and emits one standalone HTML file
(inline SVG charts, no external requests) showing worst-SNR and uncorrectable-
error-rate over time, a summary, and a table of notable events. The widget's
report button runs this and opens the result; it is also fine to run by hand.
"""
import csv
import html
import os
import sys
from datetime import datetime, timezone

SNR_WARN = 33
SNR_CRIT = 30


def parse(path):
    """Read the CSV and derive a per-row error rate from the cumulative counter.

    The log stores `uncorr_total` (raw cumulative uncorrectable codewords), not a
    pre-divided rate, so we difference consecutive samples here — nothing is lost
    to rounding, and a modem reboot (counter drops) is detectable rather than
    logged as a clean interval."""
    rows = []
    try:
        with open(path, newline="") as f:
            for r in csv.DictReader(f):
                t = r.get("timestamp", "")
                try:
                    dt = datetime.fromisoformat(t.replace("Z", "+00:00"))
                except Exception:
                    continue

                def numornone(k):
                    v = (r.get(k) or "").strip()
                    if v == "":
                        return None
                    try:
                        return float(v)
                    except Exception:
                        return None

                rows.append({
                    "t": dt,
                    "status": (r.get("status") or "").strip(),
                    "locked": numornone("locked"),
                    "channels": numornone("channels"),
                    "snr": numornone("worst_snr_db"),
                    "worst_ch": (r.get("worst_snr_ch") or "").strip(),
                    "uncorr": numornone("uncorr_total"),
                    "rate": None,   # filled below
                    "reset": False,
                })
    except FileNotFoundError:
        return rows

    # Derive the rate from consecutive cumulative samples.
    prev = None
    for r in rows:
        if r["uncorr"] is not None and prev is not None and prev["uncorr"] is not None:
            dt = (r["t"] - prev["t"]).total_seconds()
            d = r["uncorr"] - prev["uncorr"]
            if dt > 0:
                if d < 0:
                    r["reset"] = True       # counter went backwards: modem rebooted
                else:
                    r["rate"] = d / dt
        if r["uncorr"] is not None:
            prev = r
    return rows


def fmt_dur(seconds):
    s = int(seconds)
    h, rem = divmod(s, 3600)
    m, _ = divmod(rem, 60)
    if h >= 24:
        return "%dd %dh" % (h // 24, h % 24)
    if h:
        return "%dh %dm" % (h, m)
    return "%dm" % m


def svg_line(rows, key, height=230, warn=None, crit=None, y_from_zero=False,
             color="var(--accent)", unit=""):
    """Inline-SVG line chart of rows[i][key] against time. Returns an <svg> str."""
    pts = [(r["t"], r[key]) for r in rows if r[key] is not None]
    if len(pts) < 2:
        return '<div class="empty">not enough samples yet</div>'
    W, H = 900, height
    padL, padR, padT, padB = 52, 14, 12, 26
    t0 = pts[0][0].timestamp()
    t1 = pts[-1][0].timestamp()
    span = max(1.0, t1 - t0)
    ys = [p[1] for p in pts]
    ymin = 0 if y_from_zero else min(ys)
    ymax = max(ys)
    # Pad the value range a little so the line is never glued to an edge, and
    # make sure the warn/crit guides fit inside the plotted band.
    for g in (warn, crit):
        if g is not None:
            ymin = min(ymin, g)
            ymax = max(ymax, g)
    if ymax == ymin:
        ymax = ymin + 1
    pad = (ymax - ymin) * 0.08
    ymin -= pad
    ymax += pad

    def X(ts):
        return padL + (ts - t0) / span * (W - padL - padR)

    def Y(v):
        return padT + (1 - (v - ymin) / (ymax - ymin)) * (H - padT - padB)

    parts = ['<svg viewBox="0 0 %d %d" class="chart" preserveAspectRatio="none">' % (W, H)]
    # horizontal gridlines + y labels
    for i in range(5):
        v = ymin + (ymax - ymin) * i / 4
        y = Y(v)
        parts.append('<line x1="%d" y1="%.1f" x2="%d" y2="%.1f" class="grid"/>' % (padL, y, W - padR, y))
        parts.append('<text x="%d" y="%.1f" class="ylab">%s</text>' % (padL - 6, y + 3, _tidy(v)))
    # threshold guides
    for g, cls, lab in ((warn, "warn", "warn %g" % warn if warn else ""),
                        (crit, "crit", "cliff %g" % crit if crit else "")):
        if g is not None:
            y = Y(g)
            parts.append('<line x1="%d" y1="%.1f" x2="%d" y2="%.1f" class="thr %s"/>' % (padL, y, W - padR, y, cls))
            parts.append('<text x="%d" y="%.1f" class="thrlab %s">%s</text>' % (W - padR - 2, y - 4, cls, lab))
    # x labels: start / middle / end
    for frac in (0.0, 0.5, 1.0):
        ts = t0 + span * frac
        x = X(ts)
        lab = datetime.fromtimestamp(ts, tz=timezone.utc).astimezone().strftime("%H:%M")
        anchor = "start" if frac == 0 else ("end" if frac == 1 else "middle")
        parts.append('<text x="%.1f" y="%d" class="xlab" text-anchor="%s">%s</text>' % (x, H - 8, anchor, lab))
    # the data line
    d = " ".join("%.1f,%.1f" % (X(t.timestamp()), Y(v)) for t, v in pts)
    parts.append('<polyline points="%s" fill="none" stroke="%s" stroke-width="2" stroke-linejoin="round"/>' % (d, color))
    parts.append("</svg>")
    return "".join(parts)


def _tidy(v):
    if abs(v) >= 1000:
        return "%.0fk" % (v / 1000.0)
    if v == int(v):
        return "%d" % int(v)
    return "%.1f" % v


def build(rows, log_path):
    if not rows:
        body = '<div class="empty">No log data yet at <code>%s</code>.<br>Set <code>logFile</code> on the widget and let it poll.</div>' % html.escape(log_path)
        return PAGE.replace("{{BODY}}", body).replace("{{SUB}}", "no data")

    snrs = [r["snr"] for r in rows if r["snr"] is not None]
    rates = [r["rate"] for r in rows if r["rate"] is not None]
    span = (rows[-1]["t"] - rows[0]["t"]).total_seconds()
    cur = rows[-1]
    worst_snr = min(snrs) if snrs else None
    peak_rate = max(rates) if rates else None
    err_samples = sum(1 for x in rates if x > 0)
    outages = sum(1 for r in rows if r["status"] and r["status"].upper() != "OPERATIONAL")

    def stat(label, value, cls=""):
        return '<div class="stat %s"><div class="v">%s</div><div class="l">%s</div></div>' % (cls, value, label)

    cur_cls = "" if (cur["snr"] is None or cur["snr"] > SNR_WARN) else ("crit" if cur["snr"] <= SNR_CRIT else "warn")
    worst_cls = "" if (worst_snr is None or worst_snr > SNR_WARN) else ("crit" if worst_snr <= SNR_CRIT else "warn")
    cards = "".join([
        stat("samples", "%d" % len(rows)),
        stat("span", fmt_dur(span)),
        stat("current SNR", ("%g dB" % cur["snr"]) if cur["snr"] is not None else "—", cur_cls),
        stat("worst SNR", ("%g dB" % worst_snr) if worst_snr is not None else "—", worst_cls),
        stat("peak errors", ("%s/s" % _tidy(peak_rate)) if peak_rate is not None else "—",
             "crit" if peak_rate and peak_rate > 50 else ("warn" if peak_rate else "")),
        stat("error samples", "%d" % err_samples, "warn" if err_samples else ""),
        stat("not operational", "%d" % outages, "crit" if outages else ""),
    ])

    # events: any sample below the SNR warn line, with errors, rebooted, or not
    # operational (including the UNREACHABLE / PARSE_ERROR / NO_DATA markers a
    # failed poll writes).
    ev = []
    for r in rows:
        why = []
        if r["status"] and r["status"].upper() != "OPERATIONAL":
            why.append(r["status"])
        if r["snr"] is not None and r["snr"] <= SNR_WARN:
            why.append("SNR %g dB on ch%s" % (r["snr"], r["worst_ch"] or "?"))
        if r["rate"] and r["rate"] > 0:
            why.append("%s uncorrectable/s" % _tidy(r["rate"]))
        if r["reset"]:
            why.append("counter reset (modem reboot)")
        if why:
            ev.append((r["t"], "; ".join(why)))
    if ev:
        rowsh = "".join('<tr><td>%s</td><td>%s</td></tr>' %
                        (e[0].astimezone().strftime("%Y-%m-%d %H:%M:%S"), html.escape(e[1])) for e in ev[-200:])
        events = '<table class="events"><thead><tr><th>time</th><th>what</th></tr></thead><tbody>%s</tbody></table>' % rowsh
        events_note = "%d flagged sample(s)" % len(ev)
    else:
        events = '<div class="empty ok">No degraded samples — every reading was healthy.</div>'
        events_note = "all clear"

    body = """
    <section class="cards">{cards}</section>
    <section class="panel">
      <h2>Worst downstream SNR <span class="hint">higher is better · QAM256 dies near 30 dB</span></h2>
      {snr_chart}
    </section>
    <section class="panel">
      <h2>Uncorrectable errors <span class="hint">codewords lost per second · 0 is healthy</span></h2>
      {rate_chart}
    </section>
    <section class="panel">
      <h2>Events <span class="hint">{events_note}</span></h2>
      {events}
    </section>
    <footer>Generated {gen} from <code>{log}</code></footer>
    """.format(
        cards=cards,
        snr_chart=svg_line(rows, "snr", warn=SNR_WARN, crit=SNR_CRIT, color="var(--snr)"),
        rate_chart=svg_line(rows, "rate", y_from_zero=True, color="var(--err)"),
        events=events,
        events_note=events_note,
        gen=datetime.now().astimezone().strftime("%Y-%m-%d %H:%M"),
        log=html.escape(log_path),
    )
    sub = "%d samples · %s · worst SNR %s dB" % (
        len(rows), fmt_dur(span), ("%g" % worst_snr) if worst_snr is not None else "—")
    return PAGE.replace("{{BODY}}", body).replace("{{SUB}}", sub)


PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cable Modem Signal Report</title>
<style>
:root{
  --bg:#f4f5f7; --card:#fff; --ink:#1a1c1f; --muted:#6b7280; --line:#e3e6ea;
  --accent:#2563eb; --snr:#2563eb; --err:#dc2626; --warn:#d97706; --crit:#dc2626;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#14161a; --card:#1c1f25; --ink:#e8eaed; --muted:#9aa1ab; --line:#2a2f37;
  --accent:#60a5fa; --snr:#60a5fa; --err:#f87171; --warn:#fbbf24; --crit:#f87171;
}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
  font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:28px}
.wrap{max-width:960px;margin:0 auto}
header h1{margin:0 0 2px;font-size:22px}
header .sub{color:var(--muted);margin-bottom:22px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px;margin-bottom:22px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.stat .v{font-size:20px;font-weight:650}
.stat .l{color:var(--muted);font-size:12px;margin-top:2px}
.stat.warn .v{color:var(--warn)} .stat.crit .v{color:var(--crit)}
.panel{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:18px}
.panel h2{margin:0 0 12px;font-size:15px;font-weight:650}
.panel h2 .hint{color:var(--muted);font-weight:400;font-size:12px;margin-left:8px}
.chart{width:100%;height:auto;display:block}
.chart .grid{stroke:var(--line);stroke-width:1}
.chart .ylab{fill:var(--muted);font-size:11px;text-anchor:end}
.chart .xlab{fill:var(--muted);font-size:11px}
.chart .thr{stroke-dasharray:5 4;stroke-width:1.5;opacity:.8}
.chart .thr.warn{stroke:var(--warn)} .chart .thr.crit{stroke:var(--crit)}
.chart .thrlab{font-size:10px;text-anchor:end}
.chart .thrlab.warn{fill:var(--warn)} .chart .thrlab.crit{fill:var(--crit)}
.events{width:100%;border-collapse:collapse;font-size:13px}
.events th{text-align:left;color:var(--muted);font-weight:500;border-bottom:1px solid var(--line);padding:6px 8px}
.events td{padding:5px 8px;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
.empty{color:var(--muted);padding:18px;text-align:center}
.empty.ok{color:var(--muted)}
footer{color:var(--muted);font-size:12px;margin-top:8px}
code{background:var(--line);padding:1px 5px;border-radius:4px;font-size:12px}
</style></head>
<body><div class="wrap">
<header><h1>Cable Modem Signal Report</h1><div class="sub">{{SUB}}</div></header>
{{BODY}}
</div></body></html>"""


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("usage: report.py <log.csv> <out.html>\n")
        return 2
    log_path, out_path = sys.argv[1], sys.argv[2]
    rows = parse(log_path)
    out_dir = os.path.dirname(os.path.abspath(out_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(out_path, "w") as f:
        f.write(build(rows, log_path))
    sys.stdout.write(out_path + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
