'use strict';

/**
 * Takes local paths and the OS user name out of text before it leaves the machine.
 * The session's checkouts become <repo>, the home folder ~, any other absolute path …/<last two parts>,
 * and the user name (as a whole word, any case) <user>. Paths compare case-insensitively with \ and /
 * treated alike; the output always uses /.
 */

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEP = '[\\\\/]+';
const END = '(?=[\\\\/]|$|[^A-Za-z0-9_.-])';

function pathPattern(p) {
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]+/);
  return new RegExp(parts.map(esc).join(SEP) + END, 'gi');
}

const STOP = `\\s"'<>|*?`;
const DRIVE = `(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^${STOP}]*`;
const UNC = `(?<![\\\\\\w])\\\\\\\\[^${STOP}\\\\]+(?:\\\\[^${STOP}\\\\]*)+`;
const POSIX = `(?<![\\w:/.~<>-])/[^${STOP}/]+(?:/[^${STOP}/]+)+/?`;
const ABSOLUTE = new RegExp(`${DRIVE}|${UNC}|${POSIX}`, 'g');

function lastTwo(p) {
  const parts = p.split(/[\\/]+/).filter((x) => x && !/^[A-Za-z]:$/.test(x));
  return parts.length ? '…/' + parts.slice(-2).join('/') : '…';
}

/**
 * The spellings of one Windows path that shells use: C:\a\b, and /c/a/b (Git Bash, which Claude Code's
 * Bash tool runs under), /mnt/c/a/b (WSL) and /cygdrive/c/a/b (Cygwin). Other paths have one spelling.
 */
function spellings(p) {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(String(p));
  if (!m) return [p];
  const d = m[1].toLowerCase();
  return [p, `/${d}/${m[2]}`, `/mnt/${d}/${m[2]}`, `/cygdrive/${d}/${m[2]}`];
}

function makeScrubber({ roots = [], home = '', user = '' } = {}) {
  const byLength = (a, b) => b[0].length - a[0].length;
  const swaps = [
    ...roots.filter(Boolean).flatMap(spellings).map((r) => [r, '<repo>']).sort(byLength),
    ...(home ? spellings(home).map((x) => [x, '~']).sort(byLength) : []),
  ].map(([p, to]) => [pathPattern(p), to]);
  const userRe = user && user.length >= 3 ? new RegExp(`(?<![A-Za-z0-9_])${esc(user)}(?![A-Za-z0-9_])`, 'gi') : null;
  return (text) => {
    let s = String(text ?? '');
    for (const [re, to] of swaps) s = s.replace(re, to);
    s = s.replace(/(<repo>|~)((?:[\\/][^\s"'<>|*?]*)?)/g, (_, head, tail) => head + tail.replace(/\\/g, '/'));
    s = s.replace(ABSOLUTE, lastTwo);
    if (userRe) s = s.replace(userRe, '<user>');
    return s;
  };
}

module.exports = { makeScrubber };
