'use strict';
const { execFile, spawn } = require('node:child_process');

/**
 * Process snapshot used only for liveness and Codex PID matching. Read-only OS queries
 * (WMI on Windows, `ps` elsewhere); never signals or touches a process.
 *
 * Cost matters: spawning `powershell Get-CimInstance` costs ~2.8 s of CPU per scan. On Windows a single
 * long-lived helper keeps the WMI searcher loaded and answers one line-triggered query at a time.
 */
const WIN_HELPER = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Management
$q = "SELECT ProcessId,ParentProcessId,Name,CreationDate,CommandLine FROM Win32_Process WHERE Name='claude.exe' OR Name='codex.exe' OR Name='node.exe'"
$s = New-Object System.Management.ManagementObjectSearcher($q)
[Console]::Out.WriteLine('READY')
while ($null -ne ($l = [Console]::In.ReadLine())) {
  try {
    $rows = New-Object System.Collections.ArrayList
    foreach ($o in $s.Get()) {
      $cmd = [string]$o['CommandLine']
      if ($cmd -notmatch 'claude|codex') { continue }
      $dt = [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$o['CreationDate'])
      [void]$rows.Add([pscustomobject]@{ pid = [int]$o['ProcessId']; ppid = [int]$o['ParentProcessId']; name = [string]$o['Name']; start = [DateTimeOffset]::new($dt).ToUnixTimeMilliseconds(); cmd = $cmd })
    }
    [Console]::Out.WriteLine('JSON ' + (ConvertTo-Json -InputObject @($rows) -Compress))
  } catch { [Console]::Out.WriteLine('ERR ' + ($_.Exception.Message -replace '\\s+', ' ')) }
}
`;

class WinScanner {
  constructor(timeoutMs = 20000) {
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.buf = '';
    this.waiter = null;
  }

  _ensure() {
    if (this.child) return Promise.resolve();
    const encoded = Buffer.from(WIN_HELPER, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    this.buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        if (this.waiter) this.waiter(line);
      }
    });
    const drop = () => {
      if (this.child === child) this.child = null;
      if (this.waiter) this.waiter(null);
    };
    child.on('exit', drop);
    child.on('error', drop);
    child.unref?.();
    child.stdout.unref?.();
    child.stdin.on('error', () => {});
    return this._line(this.timeoutMs).then((l) => {
      if (l !== 'READY') throw new Error('process helper did not start');
    });
  }

  _line(ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiter = null;
        this.close();
        reject(new Error('process helper timed out'));
      }, ms); // deliberately ref'd: it keeps the event loop alive while a scan is in flight
      this.waiter = (line) => {
        clearTimeout(t);
        this.waiter = null;
        line == null ? reject(new Error('process helper exited')) : resolve(line);
      };
    });
  }

  async scan() {
    await this._ensure();
    const answer = this._line(this.timeoutMs);
    this.child.stdin.write('scan\n');
    const line = await answer;
    if (line.startsWith('JSON ')) return JSON.parse(line.slice(5));
    throw new Error(line.startsWith('ERR ') ? line.slice(4) : 'unexpected helper output');
  }

  close() {
    const c = this.child;
    this.child = null;
    if (c) {
      try {
        c.stdin.end();
        c.kill();
      } catch {
        /* already gone */
      }
    }
  }
}

function parseEtime(s) {
  // [[dd-]hh:]mm:ss
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  const [, d = 0, h = 0, mi, se] = m;
  return ((+d * 24 + +h) * 60 + +mi) * 60 + +se;
}

function runPosix(timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid=,etime=,args='], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const now = Date.now();
      const rows = [];
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const cmd = m[4];
        if (!/claude|codex/.test(cmd)) continue;
        const exe = cmd.split(/\s+/)[0].split('/').pop();
        if (!/^(claude|codex|node)$/.test(exe)) continue;
        const secs = parseEtime(m[3]);
        rows.push({ pid: +m[1], ppid: +m[2], name: exe, start: secs == null ? null : now - secs * 1000, cmd });
      }
      resolve(rows);
    });
  });
}

/** Existence probe: signal 0 delivers nothing, it only asks the OS whether the PID exists. */
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

class ProcessTable {
  constructor({ timeoutMs = 20000, runner, probe = pidExists, now = Date.now } = {}) {
    this.timeoutMs = timeoutMs;
    this.win = !runner && process.platform === 'win32' ? new WinScanner(timeoutMs) : null;
    this.runner = runner || (this.win ? () => this.win.scan() : () => runPosix(timeoutMs));
    this.probe = probe;
    this.now = now;
    this.byPid = new Map();
    this.list = [];
    this.ok = false;
    this.error = null;
    this.updatedAt = 0;
    this._running = null;
  }

  refresh() {
    if (this._running) return this._running;
    this._running = this.runner(this.timeoutMs)
      .then((rows) => {
        this.list = rows;
        this.byPid = new Map(rows.map((r) => [r.pid, r]));
        this.ok = true;
        this.error = null;
        this.updatedAt = this.now();
      })
      .catch((e) => {
        this.ok = false;
        this.error = String(e && e.message ? e.message : e);
      })
      .finally(() => {
        this._running = null;
      });
    return this._running;
  }

  /**
   * true / false when the table is trustworthy, null when it is not. startMs guards against PID reuse.
   * Between full scans a free existence probe catches processes that have just exited.
   */
  isAlive(pid, startMs, toleranceMs = 5000) {
    if (!pid) return null;
    if (!this.ok) return null;
    const p = this.byPid.get(pid);
    if (!p) {
      if (!this.probe(pid)) return false;
      // Exists now but was not in the last scan: it either started after that scan (alive) or the PID was
      // reused by something unrelated. A known start time older than the scan tells the two apart.
      return startMs && startMs < this.updatedAt - 1000 ? false : true;
    }
    if (startMs && p.start && Math.abs(p.start - startMs) > toleranceMs) return false;
    if (this.now() - this.updatedAt > 2000 && !this.probe(pid)) return false;
    return true;
  }

  close() {
    this.win?.close();
  }
}

module.exports = { ProcessTable, WinScanner, parseEtime, pidExists };
