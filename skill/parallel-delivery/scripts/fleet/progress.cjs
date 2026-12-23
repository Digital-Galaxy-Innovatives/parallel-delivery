'use strict';
// The team hub's progress post. The token is sent in one header and appears nowhere else.

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

function payload({ state, stories }, check) {
  return {
    ready: stories.ready.length,
    inProgress: stories.inProgress.length,
    inReview: stories.inReview.length,
    overlapping: stories.overlapping.length,
    needsDecision: stories.needsDecision.length,
    needsAttention: stories.needsAttention.length,
    done: stories.done.length,
    workingBranchGreen: check === 'green' ? true : check === 'red' ? false : null,
    lastMergeAt: state.lastMergeAt ?? null,
    lastDeployAt: state.lastDeployAt ?? null,
  };
}

// Returns the line to print.
async function post(hub, token, body) {
  let url;
  try {
    url = new URL(`${hub.replace(/\/+$/, '')}/api/progress`);
  } catch {
    return 'progress: not sent, team_hub is not an address';
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.includes(url.hostname))) {
    return 'progress: not sent, team_hub must be an https address';
  }
  try {
    const answer = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await answer.body?.cancel();
    return answer.ok ? 'progress posted' : `progress: the hub answered ${answer.status}`;
  } catch (e) {
    // Never the message: a header that cannot be sent is quoted in it, token and all.
    return `progress: not sent (${e.cause?.code || e.name})`;
  }
}

module.exports = { post, payload };
