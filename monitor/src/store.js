'use strict';
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const claude = require('./adapters/claude');
const codex = require('./adapters/codex');
const { GitCache } = require('./git');
const { ProcessTable } = require('./procs');
const { toSummary, toDetail } = require('./session');
const { usageThreshold, claudeReading, toolLimits } = require('./limits');

/**
 * Owns the set of tracked sessions. Three independent clocks:
 *   discover  – look for new/expired sessions (cheap directory scans)
 *   tail      – read newly appended transcript bytes for each session
 *   procs     – refresh the OS process table (liveness, Codex PID matching)
 * Emits 'upsert' (summary), 'remove' ({key}) and 'limits' when something visible changes.
 */
class Store extends EventEmitter {
  constructor(cfg, { procs, now = Date.now, detailPath } = {}) {
    super();
    this.cfg = cfg;
    this.now = now;
    this.detailPath = detailPath;
    this.procs = procs || new ProcessTable();
    this.git = new GitCache(3000, now);
    this.adapters = [];
    if (cfg.enableClaude) this.adapters.push(claude);
    if (cfg.enableCodex) this.adapters.push(codex);
    this.sessions = new Map(); // key -> {state, adapter, desc, lastJson, nextPollAt, summary}
    this.claudeUsage = null;
    this.usage = { threshold: usageThreshold(cfg.usageLimit), claudeEnabled: !!cfg.enableClaude, codex: null, claude: null, otherTools: cfg.limitsOtherTools || [] };
    this.timers = [];
    this.lastDiscoverAt = 0;
    this.stats = { scans: 0, discoverMs: 0, tailMs: 0, errors: [] };
  }

  // ---- discovery ----
  discover() {
    const t0 = Date.now();
    const now = this.now();
    const seen = new Set();
    for (const adapter of this.adapters) {
      let found = [];
      try {
        found = adapter.discover(this.cfg, now, this.procs);
      } catch (e) {
        this._err(`${adapter.name} discover: ${e.message}`);
      }
      for (const desc of found) {
        const key = `${desc.agent}:${desc.id}`;
        seen.add(key);
        let rec = this.sessions.get(key);
        if (!rec) {
          rec = { state: adapter.create(desc, this.cfg), adapter, desc, lastJson: null, nextPollAt: 0, summary: null };
          this.sessions.set(key, rec);
          if (this.stats.scans > 0) this._wantProcs = true; // a new session: refresh the process table soon
        }
        rec.desc = desc;
        if (adapter.refreshIdentity) adapter.refreshIdentity(rec.state, desc, this.procs);
      }
    }
    for (const [key, rec] of this.sessions) {
      if (!seen.has(key) && this.adapters.includes(rec.adapter)) {
        this.sessions.delete(key);
        this.emit('remove', { key });
      }
    }
    this._bindCodex(now);
    if (this.cfg.enableClaude && this.cfg.claudeUsageFile) {
      try {
        const text = fs.readFileSync(this.cfg.claudeUsageFile, 'utf8');
        this.claudeUsage = claudeReading(JSON.parse(text.replace(/^\uFEFF/, '')));
      } catch {
        this.claudeUsage = null; // missing or being replaced by the writer
      }
    }
    this.lastDiscoverAt = now;
    this.stats.discoverMs = Date.now() - t0;
  }

  _bindCodex(now) {
    if (!this.cfg.enableCodex) return;
    const cs = [...this.sessions.values()].filter((r) => r.adapter === codex).map((r) => r.state);
    if (cs.length) codex.bindProcesses(cs, this.procs, now);
  }

  // ---- tailing ----
  tick({ force = false } = {}) {
    const t0 = Date.now();
    const now = this.now();
    const due = [];
    for (const [key, rec] of this.sessions) {
      const s = rec.state;
      const dormant = s.ready && s.alive === false && now - (s.fileMtime || 0) > 60000;
      if (!force && now < rec.nextPollAt) continue;
      rec.nextPollAt = now + (dormant ? this.cfg.idlePollMs : this.cfg.pollMs);
      try {
        this._ingest(rec, now);
      } catch (e) {
        this._err(`${key}: ${e.stack || e.message}`);
      }
      due.push([key, rec]);
    }
    // Codex "headless" is only known once session_meta has been read, so bind processes after ingesting.
    if (due.length) this._bindCodex(now);
    for (const [key, rec] of due) this._publish(key, rec, now);
    this._publishLimits(now);
    this.stats.tailMs = Date.now() - t0;
    this.stats.scans++;
  }

  _ingest(rec, now) {
    const r = rec.state.tailer.poll();
    if (r.missing) return;
    if (r.reset) this._resetState(rec);
    const { state: s, adapter } = rec;
    s.fileMtime = r.mtimeMs;
    s.skippedBytes = r.skippedBytes || s.skippedBytes;
    const apply = (line) => {
      const o = adapter.parseLine(line);
      if (o) adapter.applyRecord(s, o, now);
    };
    for (const l of r.head) apply(l);
    if (r.head.length) s.resetDynamic();
    if (adapter === codex && r.historyEnd) {
      s.limitReading = null;
      rec.limitHistoryEnd = r.historyEnd;
    }
    for (const l of r.lines) apply(l);
    // Running background commands write to their own output files, not the transcript: read their last line.
    if (adapter.refreshBackground && s.background && s.background.size) adapter.refreshBackground(s);
    s.ready = true;
  }

  _resetState(rec) {
    const fresh = rec.adapter.create(rec.desc, this.cfg);
    fresh.tailer = rec.state.tailer;
    rec.state = fresh;
    rec.limitHistoryEnd = null;
    if (rec.adapter.refreshIdentity) rec.adapter.refreshIdentity(fresh, rec.desc, this.procs);
  }

  /**
   * A subagent's worktree is often removed once it is done; its folder name would then pose as a
   * project of its own. It belongs to its parent's project, so borrow that when its own folder is gone.
   */
  _gitFor(s) {
    const git = this.git.get(s.cwd);
    if (!s.parentKey || git.repoRoot) return git;
    const parent = this.sessions.get(s.parentKey);
    const pg = parent ? this.git.get(parent.state.cwd) : null;
    return pg && pg.repoRoot ? { ...git, repoRoot: pg.repoRoot, repoName: pg.repoName } : git;
  }

  _publish(key, rec, now) {
    const git = this._gitFor(rec.state);
    const summary = toSummary(rec.state, { now, cfg: this.cfg, git });
    const json = JSON.stringify(summary);
    if (json === rec.lastJson) return;
    rec.lastJson = json;
    rec.summary = summary;
    this.emit('upsert', summary);
  }

  _publishLimits(now) {
    const codexFiles = [];
    const hits = { codex: [], claude: [] };
    for (const rec of this.sessions.values()) {
      const { state: s, desc } = rec;
      if (s.agent === 'codex') {
        const mtime = s.fileMtime ?? desc.mtimeMs;
        if (mtime <= now) codexFiles.push({ rec, mtime });
      }
      if (!s.limitHits.length) continue;
      s.limitHits = s.limitHits.filter((h) => h.until > now);
      for (const hit of s.limitHits) hits[s.agent].push(hit);
    }
    // Match usage.ps1: start with the newest file, then keep the last reading in that file.
    codexFiles.sort((a, b) => b.mtime - a.mtime || a.rec.desc.file.localeCompare(b.rec.desc.file));
    let reading = null;
    for (const { rec } of codexFiles.slice(0, 20)) {
      const s = rec.state;
      if (!s.limitReading && rec.limitHistoryEnd) {
        try {
          s.limitReading = codex.findLimitReading(s, rec.limitHistoryEnd);
          rec.limitHistoryEnd = null;
        } catch (e) {
          this._err(`${s.key}: ${e.message}`);
        }
      }
      if (s.limitReading) {
        reading = s.limitReading;
        break;
      }
    }
    const usage = {
      ...this.usage,
      codex: toolLimits(reading, hits.codex, now),
      claude: toolLimits(this.claudeUsage, hits.claude, now),
    };
    if (JSON.stringify(usage) === JSON.stringify(this.usage)) return;
    this.usage = usage;
    this.emit('limits', usage);
  }

  // ---- queries ----
  list({ includeLimits = true } = {}) {
    const published = [...this.sessions.values()].filter((r) => r.summary);
    if (includeLimits) return published.map((r) => r.summary);
    const now = this.now();
    return published.map((r) => toSummary(r.state, { now, cfg: this.cfg, git: this._gitFor(r.state), includeLimits }));
  }

  limits() {
    return this.usage;
  }

  detail(key) {
    const rec = this.sessions.get(key);
    if (!rec) return null;
    const now = this.now();
    const detail = toDetail(rec.state, { now, cfg: this.cfg, git: this._gitFor(rec.state) });
    if (!this.detailPath) return detail;
    const { detailPath } = this;
    return { ...detail, cwd: detailPath(detail.cwd), repoRoot: detailPath(detail.repoRoot),
      source: detailPath(detail.source), files: detail.files.map(detailPath) };
  }

  /** Git info of a session's own folder (not borrowed from its parent), or null for an unknown session. */
  gitOf(key) {
    const rec = this.sessions.get(key);
    return rec ? this.git.get(rec.state.cwd) : null;
  }

  meta() {
    return {
      now: this.now(),
      host: this.cfg.host,
      historyHours: this.cfg.historyHours,
      stallMinutes: this.cfg.stallMinutes,
      adapters: this.adapters.map((a) => a.name),
      processScan: { ok: this.procs.ok, error: this.procs.error, updatedAt: this.procs.updatedAt },
      sessions: this.sessions.size,
      stats: { ...this.stats, errors: this.stats.errors.slice(-5) },
      report: this.reportStatus ? this.reportStatus() : null,
    };
  }

  _err(msg) {
    this.stats.errors.push(`${new Date().toISOString()} ${msg}`.slice(0, 500));
    if (this.stats.errors.length > 20) this.stats.errors.shift();
  }

  // ---- lifecycle ----
  async prime() {
    await this.procs.refresh();
    this.discover();
    this.tick({ force: true });
  }

  start() {
    const every = (ms, fn) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(this.cfg.processMs, () => this.procs.refresh());
    every(2000, () => {
      if (this._wantProcs) {
        this._wantProcs = false;
        this.procs.refresh();
      }
    });
    every(this.cfg.discoverMs, () => {
      try {
        this.discover();
      } catch (e) {
        this._err(e.message);
      }
    });
    every(Math.min(this.cfg.pollMs, 1000), () => this.tick());
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.procs.close?.();
  }
}

module.exports = { Store };
