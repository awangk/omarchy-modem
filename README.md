# omarchy-modem

DOCSIS cable-modem signal health in the [Omarchy](https://omarchy.org) 4 bar:
downstream SNR and power, upstream power, and the **live uncorrectable-codeword
rate** — the number that actually predicts intermittent dropouts.

The bar shows the worst downstream SNR and the current uncorrectable rate.
Clicking opens a panel with modem status, uptime, every downstream channel
(frequency, power, SNR, error rate), and the upstream channels.

| Bar | Meaning |
|---|---|
| `󰞂 38dB 0/s` | Healthy: worst SNR across locked channels, no uncorrectable errors |
| `󰞂 34dB –/s` | Healthy; `–` means only one sample so far (rate needs two polls) |
| `󰀦 30dB 1.1k/s` | A channel is at the demod cliff and shedding data right now |
| `󰀦 offline` | Modem unreachable |
| `󰀦 auth` | Modem rejected the login — auto-refresh paused (see below) |
| `󰀦 pw` | Password file missing or unreadable |
| `󰞂 setup` | No `host` configured |

The urgent color means something needs attention; `󰀦` marks the critical cases.
"Worst SNR" is the lowest SNR among the currently locked downstream channels —
QAM256 demodulates down to ~30 dB, so a channel sitting at 30 is one bad moment
from dropping out. The uncorrectable rate is computed as the delta between two
polls, so it reflects errors happening *now*, not a counter that has been
climbing since the last modem reboot.

## What it talks to

Sagemcom DOCSIS modems, over either of two APIs, detected on every poll:

- **REST** (`http://<host>/api/v1/…`) — tested against the **F@st 3896**
  (Hiper, Denmark). Login is `login-params` (salt + nonce cookies), then an
  auth key of SHA-512 over a SHA-512-crypt of the password. Reads
  `docsis-info/connection`, `docsis-info/network_parameters` and `deviceInfo`,
  then logs out. In router mode the 3896 answers on its LAN address
  (`192.168.0.1`), not `192.168.100.1`.
- **XMO** (`http://<host>/cgi/json-req`) — tested against the **FAST3890V3**
  (TDC/YouSee, Denmark), used when the REST login endpoint is absent. Reads
  `Device/Docsis/CableModem/{Status,Downstreams,Upstreams}` and
  `Device/DeviceInfo/UpTime`.

The REST probe (`login-params`) is not a login attempt, so detection never
counts toward the modem's failed-login lockout. The 3896 reports no lock flag:
a downstream channel without an SNR is shown as unlocked.

It only ever *reads*. It never changes modem configuration.

## Requirements

- Omarchy 4.x
- A Sagemcom cable modem (F@st 3896 REST or F@st 3890 XMO) reachable over
  HTTP — `192.168.0.1` for a 3896 in router mode, `192.168.100.1` for a 3890
- `python3` (the fetch uses only its standard library)

> **Reaching the modem.** A DOCSIS modem's management address is usually
> `192.168.100.1` (the F@st 3896 in router mode uses its LAN address,
> `192.168.0.1`, instead; on `192.168.100.1` it only serves HTTPS). If your router's LAN is also `192.168.100.0/24`, the modem is
> shadowed and unreachable — renumber the LAN to any other subnet first.

## Privileges

Plugins run **unsandboxed, with your full user permissions, inside the shared
Omarchy shell process**. This one:

- **Reads** the modem password from `passwordFile` and logs in to the modem.
- **Talks to** the modem over HTTP on your LAN (nothing leaves the LAN; there
  are no external services or telemetry).
- **Writes** to disk only when you set `logFile`: it appends CSV rows there and
  creates the parent directory (`mkdir -p`) and a `<logFile>.lock` directory. It
  writes nowhere else.
- **Spawns** `python3` each poll (the fetch), plus — only when logging — a short
  `sh` append, and `xdg-open` when you click the report button.

## Install

```bash
omarchy plugin add https://github.com/awangk/omarchy-modem.git --enable --yes
```

Plugins run as unsandboxed QML inside `omarchy-shell`. Without `--enable` the
plugin installs disabled so you can read it first.

## Configure

1. Put the modem password in a file the widget can read:

   ```bash
   install -m 600 /dev/stdin ~/.config/omarchy/modem-password <<<'YOUR_MODEM_PASSWORD'
   ```

2. Set `host` (and `user`, if not `admin`) on the widget in
   `~/.config/omarchy/shell.json`. Defaults suit a F@st 3890 at
   `192.168.100.1` with user `admin`; a F@st 3896 in router mode needs
   `"host": "192.168.0.1"`.

### Interacting

- **Left-click** — open/close the detail panel
- **Middle-click** — force a refresh (and clear an auth pause)
- **Right-click** — open the modem web UI in a browser

### The auth pause

Sagemcom modems lock the account after a handful of failed logins. So if the
modem rejects the credentials, the widget shows `󰀦 auth` and **stops
auto-polling** rather than walking into a lockout. Fix `user` / the password
file, then middle-click (or just edit the settings) to resume.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `host` | `192.168.100.1` | Modem management IP |
| `user` | `admin` | Web-UI username |
| `passwordFile` | `~/.config/omarchy/modem-password` | File with the password (chmod 600) |
| `refreshIntervalSec` | `30` | Poll interval when the panel is closed |
| `openRefreshIntervalSec` | `2` | Poll interval while the panel is open |
| `snrWarn` / `snrCrit` | `33` / `31` | Downstream SNR thresholds (dB) |
| `uncorrRateWarn` / `uncorrRateCrit` | `5` / `50` | Uncorrectable codewords/sec per channel |
| `dsPowerWarn` / `dsPowerCrit` | `7` / `10` | Downstream power magnitude (±dBmV) |
| `usPowerWarn` / `usPowerCrit` | `50` / `52` | Upstream (ATDMA) power ceiling (dBmV) |
| `usPowerFloor` | `30` | Upstream power floor (dBmV) |
| `logFile` | `""` | Append a CSV row per poll to this file; blank disables logging |

## Logging

Set `logFile` to record signal health over time — invaluable for an
*intermittent* fault, since it leaves a timestamped trail you can correlate
with dropouts or hand to your ISP:

```json
{ "id": "awangk.modem", "host": "192.168.100.1",
  "logFile": "~/.local/state/omarchy/modem-signal.csv" }
```

One row per poll, throttled to `refreshIntervalSec` so leaving the panel open
(2 s cadence) doesn't flood it:

```
timestamp,status,uptime_s,locked,channels,worst_snr_db,worst_snr_ch,uncorr_total
2026-09-10T14:03:41.549Z,OPERATIONAL,228436,26,26,41,6,10521514
2026-09-10T14:11:13.379Z,OPERATIONAL,228887,26,26,41,6,10521514
2026-09-10T14:11:44.006Z,UNREACHABLE,,,,,,
```

`worst_snr_db` is the drift indicator — instantaneous, so a column that slides
from 41 toward 30 is the fault returning, and `worst_snr_ch` names which channel.
`uncorr_total` is the raw cumulative uncorrectable-codeword counter (not a
pre-divided rate), so nothing is lost to rounding and a modem reboot shows up as
the counter dropping; the report derives the error rate by differencing rows. A
failed poll writes a `status` of `UNREACHABLE`, `PARSE_ERROR`, or `NO_DATA` with
empty metrics, so a gap in the trail means the widget was down, never that the
modem was fine. On a multi-monitor setup a single instance owns the file (an
atomic `<logFile>.lock`). At 30 s polling the file grows ~150 KB/day; point it
somewhere you can rotate, or clear it between investigations.

### Visual report

When `logFile` is set, the detail panel shows an **Open signal report** button.
It runs the bundled `report.py` over the log and opens a self-contained HTML
page in your browser — inline-SVG charts of worst SNR (with the 30 dB cliff
marked) and error rate over time, a summary, and a table of every degraded
sample. No external requests; everything is inlined. Run it by hand too:

```bash
python3 report.py ~/.local/state/omarchy/modem-signal.csv /tmp/report.html
```

OFDMA upstream channels are shown but their power is not used for alerting: this
firmware reports OFDMA power in a different scale (~95 dBmV) that is not a real
level. Only the ATDMA channels carry a trustworthy transmit-power number.

## How it's built

- `manifest.json` — plugin metadata, defaults, and the settings schema.
- `Model.js` — pure, node-testable JS: it emits the python fetch script,
  normalizes the XMO reply, computes per-poll error rates, and renders the bar
  label, tooltip, and panel rows. No QML dependencies.
- `ModemPanel.qml` — Quickshell wiring: the poll lifecycle, the `Process` that
  runs the fetch script, and the bar button plus detail panel.
- `test/model-test.js` — exercises `Model.js` under plain node:
  `node test/model-test.js`.

The password is read from its file by the fetch script itself, so it never
appears in the process table (`python3 -c <script>` carries no secret in argv).

## License

MIT — see [LICENSE](LICENSE).
