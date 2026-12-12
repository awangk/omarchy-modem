import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Ui
import "Model.js" as Model

// Bar widget plus detail popup for a DOCSIS cable modem: downstream SNR/power,
// upstream power, and the live uncorrectable-codeword rate, polled over the
// Sagemcom REST (F@st 3896) or XMO (F@st 3890) API. Parsing and formatting live in Model.js; this file is
// wiring, presentation, and the poll lifecycle.
//
// Not called Panel.qml: a local Panel.qml would shadow qs.Ui's own Panel type
// in this directory and the plugin fails to load.
Panel {
  id: root
  moduleName: "awangk.modem"
  ipcTarget: "awangk.modem"
  // A bar surface exists per monitor, so this widget is live once per screen.
  // Let a single instance own the IpcHandler (the first-party pattern) instead
  // of each screen registering a duplicate handler for the same target.
  manageIpc: false

  readonly property bool vertical: bar ? bar.vertical : false
  readonly property string home: Quickshell.env("HOME") || ""

  readonly property string host: String(setting("host", "192.168.100.1")).trim()
  readonly property string user: String(setting("user", "admin")).trim()
  readonly property string passwordFile: String(setting("passwordFile", "~/.config/omarchy/modem-password"))
  readonly property int refreshIntervalSec: clampInt(setting("refreshIntervalSec", 30), 5, 3600)
  readonly property int openRefreshIntervalSec: clampInt(setting("openRefreshIntervalSec", 2), 2, 60)
  readonly property int activeIntervalSec: opened ? openRefreshIntervalSec : refreshIntervalSec
  readonly property int timeoutSec: Math.max(2, Math.min(20, Math.floor(refreshIntervalSec / 2)))

  readonly property var cfg: ({
    host: host,
    user: user,
    passwordFile: passwordFile,
    label: String(setting("label", "")),
    snrWarn: clampInt(setting("snrWarn", 33), 10, 50),
    snrCrit: clampInt(setting("snrCrit", 31), 10, 50),
    uncorrRateWarn: clampInt(setting("uncorrRateWarn", 5), 1, 100000),
    uncorrRateCrit: clampInt(setting("uncorrRateCrit", 50), 1, 1000000),
    dsPowerWarn: clampInt(setting("dsPowerWarn", 7), 1, 20),
    dsPowerCrit: clampInt(setting("dsPowerCrit", 10), 1, 30),
    usPowerWarn: clampInt(setting("usPowerWarn", 50), 30, 60),
    usPowerCrit: clampInt(setting("usPowerCrit", 52), 30, 65),
    usPowerFloor: clampInt(setting("usPowerFloor", 30), 10, 45),
    logFile: String(setting("logFile", "")).trim(),
    vertical: root.vertical
  })

  // Normalized modem state from the latest poll, and the one before it — the
  // previous snapshot is what turns cumulative counters into a live rate.
  property var serverState: null
  property var prevState: null
  property double prevTs: 0
  property var view: ({ level: 0, text: "", tooltip: "" })

  // Set when the modem rejects the credentials. Auto-polling stops while this is
  // true, because the modem locks the account after repeated failed logins.
  // Cleared by a config change or a manual (middle-click) retry.
  property bool authPaused: false

  readonly property var summary: Model.summary(serverState, prevState, dtSec(), cfg)
  readonly property var downRows: Model.downRows(serverState, prevState, dtSec(), cfg)
  readonly property var upRows: Model.upRows(serverState, cfg)

  function clampInt(value, min, max) {
    var n = parseInt(String(value), 10)
    if (!isFinite(n)) n = min
    return Math.max(min, Math.min(max, n))
  }

  // Seconds between the previous snapshot and now, for the rate math. 0 when
  // there is no previous sample yet, which Model reads as "no rate".
  function dtSec() {
    if (!prevState || prevTs <= 0) return 0
    return (Date.now() - prevTs) / 1000
  }

  function levelColor(level) {
    if (level === 0) return Color.popups.text
    if (level === 1) return Qt.darker(Color.popups.text, 1.2)
    return root.bar ? root.bar.urgent : Color.urgent
  }

  function refresh() {
    if (poll.running || authPaused) return
    if (!host) {
      root.serverState = null
      root.view = Model.renderError(0, "", cfg)
      return
    }
    poll.command = ["python3", "-c",
      Model.fetchScript(host, user, Model.expandHome(passwordFile, home), timeoutSec)]
    poll.running = true
  }

  function manualRetry() {
    authPaused = false
    refresh()
  }

  function openWebUi() {
    if (!bar || !host) return
    bar.run("xdg-open " + Model.pyStr("http://" + host))
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onCfgChanged: {
    authPaused = false          // a settings edit is a chance to fix bad creds
    refreshSoon.restart()
  }

  Component.onCompleted: {
    instanceId = "w" + Math.floor(Math.random() * 1e9)
    refresh()
  }

  Timer {
    id: pollTimer
    interval: root.activeIntervalSec * 1000
    repeat: true
    running: true
    onTriggered: root.refresh()
  }

  // Opening should show fresh numbers *now* and then keep them fresh. Two
  // QML gotchas make this fiddlier than it looks: a running Timer ignores an
  // interval *binding* change until it next fires, and inside this handler the
  // binding may not even have re-evaluated yet. So set the interval explicitly
  // to the new cadence, poll once immediately, then restart the timer onto it.
  onOpenedChanged: {
    pollTimer.interval = (opened ? openRefreshIntervalSec : refreshIntervalSec) * 1000
    if (opened) refresh()
    pollTimer.restart()
  }

  Timer {
    id: refreshSoon
    interval: 400
    repeat: false
    onTriggered: root.refresh()
  }

  Process {
    id: poll
    running: false
    command: []
    stdout: StdioCollector { id: pollOut; waitForEnd: true }
    stderr: StdioCollector { id: pollErr; waitForEnd: true }
    onExited: function(exitCode) {
      var body = String(pollOut.text || "")
      if (exitCode !== 0) {
        root.serverState = null
        root.prevState = null
        // 91 is an auth rejection: stop hammering a modem that locks accounts.
        if (exitCode === 91) root.authPaused = true
        root.view = Model.renderError(exitCode, pollErr.text, root.cfg)
        // Record a marker only for a real connectivity loss (exit 7). A missing
        // password (90) or auth rejection (91) is a config problem, not a
        // signal event, and 91 pauses polling anyway.
        if (exitCode === 7) root.writeStatus("UNREACHABLE")
        return
      }
      var payload = null
      try {
        payload = JSON.parse(body)
      } catch (e) {
        root.view = Model.renderApiError("Response was not JSON: " + body.slice(0, 200), root.cfg)
        root.writeStatus("PARSE_ERROR")
        return
      }
      var next = Model.normalize(payload)
      if (!next) {
        root.view = Model.renderApiError("Response had no modem data", root.cfg)
        root.writeStatus("NO_DATA")
        return
      }
      // Roll the window forward: the state we had becomes `prev`, so the next
      // render can compute a rate against it.
      root.prevState = root.serverState
      root.prevTs = root.serverState ? root.lastTs : 0
      root.lastTs = Date.now()
      root.serverState = next
      root.view = Model.render(next, root.prevState, root.dtSec(), root.cfg)
      root.writeLog()
    }
  }
  property double lastTs: 0

  // ---- CSV logging ---------------------------------------------------------
  // Appends one row per poll when `logFile` is set — a healthy row on success,
  // a status row (UNREACHABLE / PARSE_ERROR / NO_DATA) on failure, so a gap in
  // the trail always means "widget was down", never "modem was fine".
  //
  // Robustness details, each guarding a way the log could lie:
  //  - Single writer: a bar surface exists per monitor, so N instances would
  //    otherwise append N rows and race the header. An atomic mkdir lock with a
  //    heartbeat elects one writer and hands over if it dies. (instanceId +
  //    epoch are argv $4/$5; the append is race-free under the lock.)
  //  - Throttle uses a clamped delta so an NTP/suspend backward clock step
  //    logs immediately instead of freezing logging until the clock catches up.
  //  - lastLogTs only advances once a write is actually dispatched, and a write
  //    already in flight defers rather than dropping the row.
  //  - An unexpanded "~" (empty $HOME) or a failing write is surfaced, not
  //    silently written to a stray "~" directory or lost.
  // Paths and rows travel as argv, never interpolated into the script.
  property double lastLogTs: 0
  property string instanceId: ""
  property string logError: ""

  readonly property string logLockScript:
    'f="$1"; hdr="$2"; row="$3"; me="$4"; now="$5"; d="$1.lock"\n'
    + 'if ! mkdir "$d" 2>/dev/null; then\n'
    + '  own=$(cat "$d/o" 2>/dev/null); oid=${own%% *}; ot=${own##* }\n'
    + '  if [ -n "$ot" ] && [ "$ot" != "$own" ] && [ $((now-ot)) -le 90 ] && [ "$oid" != "$me" ]; then exit 0; fi\n'
    + 'fi\n'
    + 'printf "%s %s\\n" "$me" "$now" > "$d/o"\n'
    + 'dir=$(dirname "$f"); mkdir -p "$dir" 2>/dev/null || { echo "mkdir failed: $dir" >&2; exit 3; }\n'
    + '{ [ -s "$f" ] || printf "%s\\n" "$hdr" > "$f"; printf "%s\\n" "$row" >> "$f"; } || { echo "write failed: $f" >&2; exit 4; }'

  Process {
    id: logWriter
    running: false
    command: []
    stderr: StdioCollector { id: logErr; waitForEnd: true }
    onExited: function(code) {
      root.logError = code === 0 ? "" : ("log write failed: " + String(logErr.text || "").trim())
    }
  }

  // Emit one row (already-formatted CSV) subject to the throttle and lock.
  function logWrite(line) {
    if (!cfg.logFile || !line) return
    var path = Model.expandHome(cfg.logFile, home)
    if (path.charAt(0) === "~") {           // $HOME was empty; refuse to guess
      logError = "logFile is ~-relative but $HOME is unset — logging disabled"
      return
    }
    var now = Date.now()
    var since = now - lastLogTs
    // Throttle to the closed interval, but a backward clock step (since < 0)
    // must log now rather than freeze until the clock catches up.
    if (lastLogTs > 0 && since >= 0 && since < (refreshIntervalSec - 1) * 1000) return
    if (logWriter.running) return           // previous write in flight; retry next poll (lastLogTs not advanced)
    lastLogTs = now
    logWriter.command = ["sh", "-c", logLockScript,
      "sh", path, Model.logHeader(), line, instanceId, String(Math.floor(now / 1000))]
    logWriter.running = true
  }

  function writeLog() { logWrite(Model.logLine(serverState)) }
  function writeStatus(status) { logWrite(Model.logStatusLine(status)) }

  // ---- HTML report ---------------------------------------------------------
  // Runs the bundled report.py over the log to build a self-contained HTML page
  // (inline-SVG charts, no network), then hands the open to the bar's detached
  // launcher. Paths travel as argv, never interpolated into a script.
  property string reportError: ""
  property string reportOut: ""

  Process {
    id: reportProc
    running: false
    command: []
    stderr: StdioCollector { id: reportErr; waitForEnd: true }
    onExited: function(code) {
      if (code !== 0) {
        root.reportError = "report failed: "
          + (String(reportErr.text || "").trim() || ("exit " + code))
        return
      }
      root.reportError = ""
      // The open must NOT run inside this Process. `xdg-open` waits on a browser
      // it had to launch, so a cold browser keeps this Process running for the
      // browser's entire lifetime: `running` stays true, every later click is a
      // silent no-op until the shell restarts, and the whole browser hangs off
      // the shell process. bar.run() is the detached path openWebUi() uses.
      if (root.bar) root.bar.run("xdg-open " + Model.pyStr(root.reportOut))
      else root.reportError = "no bar to open the report with: " + root.reportOut
    }
  }

  function openReport() {
    if (!cfg.logFile) return
    if (reportProc.running) return          // generation in flight; ignore the re-click
    var script = Model.fileUrlToPath(Qt.resolvedUrl("report.py"))
    var log = Model.expandHome(cfg.logFile, home)
    reportOut = Model.expandHome("~/.local/state/omarchy/modem-report.html", home)
    if (log.charAt(0) === "~" || reportOut.charAt(0) === "~") {
      reportError = "report path is ~-relative but $HOME is unset"
      return
    }
    reportProc.command = ["python3", script, log, reportOut]
    reportProc.running = true
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.view.text
    fontSize: Style.font.body
    tooltipText: ""
    active: root.view.level > 0
    activeColor: root.bar ? root.bar.urgent : Color.urgent

    onPressed: function(b) {
      if (b === Qt.RightButton) root.openWebUi()
      else if (b === Qt.MiddleButton) root.manualRetry()
      else root.toggle()
    }
  }

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: keyCatcher
    contentWidth: panel.fittedContentWidth(Style.space(380))
    contentHeight: panel.fittedContentHeight(column.implicitHeight)

    PanelKeyCatcher {
      id: keyCatcher
      anchors.fill: parent
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }

      Column {
        id: column
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        spacing: Style.space(10)

        // ---------- Header: status, uptime, worst SNR, live rate ----------
        Item {
          width: parent.width
          implicitHeight: Math.max(hTitle.implicitHeight, hState.implicitHeight)

          Text {
            id: hTitle
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            textFormat: Text.PlainText
            text: root.cfg.label || root.host
            color: Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.title
            font.bold: true
          }

          Text {
            id: hState
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            textFormat: Text.PlainText
            text: root.summary
              ? (root.summary.status.toLowerCase() + " · up " + root.summary.uptime)
              : "no data"
            color: root.summary && root.summary.status.toUpperCase() === "OPERATIONAL"
              ? Qt.darker(Color.popups.text, 1.4)
              : (root.bar ? root.bar.urgent : Color.urgent)
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }
        }

        // ---------- Signal summary ----------
        Item {
          width: parent.width
          visible: root.summary !== null
          implicitHeight: sumLeft.implicitHeight

          Text {
            id: sumLeft
            anchors.left: parent.left
            textFormat: Text.PlainText
            text: root.summary
              ? (root.summary.locked + "/" + root.summary.total + " channels locked")
              : ""
            color: Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.body
          }

          Text {
            anchors.right: parent.right
            textFormat: Text.PlainText
            text: root.summary
              ? ("worst SNR " + (root.summary.worstSnr === null ? "?" : root.summary.worstSnr)
                 + " dB · " + root.summary.rate + " uncorr/s")
              : ""
            color: Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }
        }

        PanelSeparator { width: parent.width; visible: root.downRows.length > 0 }

        PanelSectionHeader {
          text: "DOWNSTREAM"
          foreground: Color.popups.text
          visible: root.downRows.length > 0
        }

        // ---------- One row per downstream channel ----------
        Column {
          width: parent.width
          spacing: Style.space(3)

          Repeater {
            model: root.downRows

            Item {
              required property var modelData
              width: column.width
              implicitHeight: dCh.implicitHeight

              Text {
                id: dCh
                anchors.left: parent.left
                width: Style.space(70)
                textFormat: Text.PlainText
                text: "ch" + parent.modelData.ch + "  " + parent.modelData.freq + "M"
                color: root.levelColor(parent.modelData.level)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              Text {
                id: dPwr
                anchors.left: dCh.right
                width: Style.space(52)
                textFormat: Text.PlainText
                text: parent.modelData.power + " dBmV"
                color: Qt.darker(Color.popups.text, 1.3)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              Text {
                id: dSnr
                anchors.left: dPwr.right
                width: Style.space(46)
                textFormat: Text.PlainText
                text: parent.modelData.snr + " dB"
                color: root.levelColor(parent.modelData.level)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              Text {
                anchors.right: parent.right
                textFormat: Text.PlainText
                text: parent.modelData.rate + "/s"
                color: parent.modelData.level === 2
                  ? (root.bar ? root.bar.urgent : Color.urgent)
                  : Qt.darker(Color.popups.text, 1.4)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }
            }
          }
        }

        PanelSeparator { width: parent.width; visible: root.upRows.length > 0 }

        PanelSectionHeader {
          text: "UPSTREAM"
          foreground: Color.popups.text
          visible: root.upRows.length > 0
        }

        Column {
          width: parent.width
          spacing: Style.space(3)

          Repeater {
            model: root.upRows

            Item {
              required property var modelData
              width: column.width
              implicitHeight: uCh.implicitHeight

              Text {
                id: uCh
                anchors.left: parent.left
                width: Style.space(70)
                textFormat: Text.PlainText
                text: "ch" + parent.modelData.ch + "  " + parent.modelData.freq + "M"
                color: root.levelColor(parent.modelData.level)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              Text {
                anchors.left: uCh.right
                width: Style.space(66)
                textFormat: Text.PlainText
                text: parent.modelData.power === "—" ? "—" : parent.modelData.power + " dBmV"
                color: root.levelColor(parent.modelData.level)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              Text {
                anchors.right: parent.right
                textFormat: Text.PlainText
                text: parent.modelData.mod
                color: Qt.darker(Color.popups.text, 1.4)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }
            }
          }
        }

        // ---------- Error / unconfigured fallback ----------
        Text {
          width: parent.width
          visible: root.serverState === null
          textFormat: Text.PlainText
          text: root.view.tooltip
          wrapMode: Text.WordWrap
          color: Color.popups.text
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }

        // ---------- Report button (only when logging is on) ----------
        PanelSeparator { width: parent.width; visible: root.cfg.logFile !== "" }

        Rectangle {
          width: parent.width
          visible: root.cfg.logFile !== ""
          implicitHeight: Style.space(30)
          radius: Style.space(7)
          color: reportArea.containsMouse
            ? Qt.rgba(Color.popups.text.r, Color.popups.text.g, Color.popups.text.b, 0.10)
            : Qt.rgba(Color.popups.text.r, Color.popups.text.g, Color.popups.text.b, 0.05)

          Text {
            anchors.centerIn: parent
            textFormat: Text.PlainText
            // U+F0378 nf-md-chart_line, then label + external-link arrow
            text: "󰍸  Open signal report  ↗"
            color: Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }

          MouseArea {
            id: reportArea
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.openReport()
          }
        }

        // Surface a failed log write so an unwritable path is noticed now, not
        // weeks later when the data is needed and the file turns out empty.
        Text {
          width: parent.width
          visible: root.logError !== ""
          textFormat: Text.PlainText
          text: "⚠ " + root.logError
          wrapMode: Text.WordWrap
          color: root.bar ? root.bar.urgent : Color.urgent
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }

        // Same for a failed report build: the button is one click with no other
        // feedback, so a python or path error has to land somewhere visible.
        Text {
          width: parent.width
          visible: root.reportError !== ""
          textFormat: Text.PlainText
          text: "⚠ " + root.reportError
          wrapMode: Text.WordWrap
          color: root.bar ? root.bar.urgent : Color.urgent
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }
      }
    }
  }
}
