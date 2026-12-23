'use strict';
// Asks an agent for judgement and checks every entry of what it says before any of it is used.
const { offered } = require('./rules.cjs');

const MAX_BRIEF = 20000;
const LISTS = {
  start: { id: 'issue', fields: { issue: 'int', brief: 'brief', tool: 'text', model: 'text', effort: 'word', reason: 'note?' } },
  fixes: { id: 'issue', fields: { issue: 'int', brief: 'brief', tool: 'text', model: 'text', effort: 'word' } },
  retries: { id: 'issue', fields: { issue: 'int', again: 'bool', note: 'note?' } },
  reviews: { id: 'pr', fields: { pr: 'int', tool: 'text', model: 'text', effort: 'word' } },
};
const TYPES = {
  int: (v) => Number.isInteger(v) && v > 0,
  bool: (v) => typeof v === 'boolean',
  text: (v) => typeof v === 'string' && v.length > 0,
  word: (v) => typeof v === 'string' && /^[A-Za-z0-9-]{1,20}$/.test(v),
  brief: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_BRIEF,
  'note?': (v) => v === undefined || (typeof v === 'string' && v.length <= MAX_BRIEF),
};
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function parse(text) {
  const trimmed = String(text).trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  try {
    const value = JSON.parse(fenced ? fenced[1] : trimmed);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function problem(entry, list, asked, s) {
  if (!isObject(entry)) return 'not an object';
  const { id, fields } = LISTS[list];
  const unknown = Object.keys(entry).find((k) => !Object.hasOwn(fields, k));
  if (unknown) return 'an unknown key';
  const wrong = Object.entries(fields).find(([k, type]) => !TYPES[type](entry[k]));
  if (wrong) return `no usable "${wrong[0]}"`;
  if (!asked[list].some((a) => a[id] === entry[id])) return `#${entry[id]} was not asked about`;
  if (fields.tool && !offered(s).some((o) => o.tool === entry.tool && o.model === entry.model)) {
    return 'a tool and model that are not both in agents: and on a current card';
  }
  return null;
}

// Returns { answer, refused }: answer is null when nothing of the text is usable.
function check(text, asked, s) {
  const raw = parse(text);
  if (!raw) return { answer: null, refused: ["The coordinator's answer is not one JSON object: none of it is used."] };
  const answer = { start: [], fixes: [], retries: [], reviews: [], status: '' };
  const refused = [];
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'status' && typeof value === 'string') answer.status = value.slice(0, 2000);
    else if (Object.hasOwn(LISTS, key) && Array.isArray(value)) {
      value.forEach((entry, i) => {
        const id = LISTS[key].id;
        const why = problem(entry, key, asked, s)
          || (answer[key].some((e) => e[id] === entry[id]) ? `a second entry for #${entry[id]}` : null);
        if (why) refused.push(`${key} entry ${i + 1}: ${why}.`);
        else answer[key].push(entry);
      });
    } else refused.push('An unknown or wrongly typed key in the answer.');
  }
  return { answer, refused };
}

module.exports = { check, parse };
