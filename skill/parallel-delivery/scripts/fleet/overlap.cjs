'use strict';
// Which two stories change the same file. Plain data in, plain data out.

// branches: [{ story, branch, files, claimed, claimedAt }]. Returns [{ first, later, files }], later = claimed later.
function overlaps(branches, ignore) {
  const stories = new Map();
  for (const b of branches) {
    const s = stories.get(b.story) || { story: b.story, files: new Set(), claimed: new Set(), at: b.claimedAt };
    b.files.forEach((f) => s.files.add(f));
    (b.claimed || []).forEach((f) => s.claimed.add(f));
    stories.set(b.story, s);
  }
  const list = [...stories.values()].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.story - b.story);
  const found = [];
  list.forEach((first, i) => {
    for (const later of list.slice(i + 1)) {
      const files = [...first.files].filter((f) => later.files.has(f) && !ignore.includes(f)
        && !first.claimed.has(f) && !later.claimed.has(f)).sort();
      if (files.length) found.push({ first: first.story, later: later.story, files });
    }
  });
  return found;
}

module.exports = { overlaps };
