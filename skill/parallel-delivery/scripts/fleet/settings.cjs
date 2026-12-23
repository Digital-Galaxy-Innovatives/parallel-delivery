'use strict';
// delivery.yml, read as the shell scripts read it: the first "key: value" line at the start of a line.

const TEXT_KEYS = ['coordinator_agent', 'working_branch', 'release_branch', 'branch_pattern', 'deploy_command', 'health_url', 'team_hub'];

function value(lines, key) {
  const line = lines.find((l) => l.startsWith(`${key}:`));
  if (line === undefined) return '';
  return line.slice(key.length + 1).trimStart().replace(/^#.*$/, '').replace(/\s+#.*$/, '').trimEnd();
}

// "tool" or "tool:model".
function agent(text) {
  const at = text.indexOf(':');
  return at < 0 ? { tool: text, model: null } : { tool: text.slice(0, at).trim(), model: text.slice(at + 1).trim() || null };
}

function parse(text) {
  const lines = String(text).split(/\r?\n/);
  const get = (key) => value(lines, key);
  const number = (key, fallback) => (/^\d+$/.test(get(key)) ? Number(get(key)) : fallback);
  const cfg = Object.fromEntries(TEXT_KEYS.map((k) => [k, get(k)]));
  return {
    ...cfg,
    fleet: get('fleet') || 'off',
    agents: get('agents').split(',').map((a) => a.trim()).filter(Boolean).map(agent),
    coordinator: cfg.coordinator_agent ? agent(cfg.coordinator_agent) : null,
    maxAttempts: number('fleet_max_attempts', 2),
    maxRounds: number('fleet_max_review_rounds', 2),
    cardDays: number('fleet_card_days', 14),
    jobTimeout: number('fleet_job_timeout_minutes', 120),
    overlapIgnore: (get('overlap_ignore') || 'CHANGELOG.md').split(/\s+/),
  };
}

module.exports = { parse };
