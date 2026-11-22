// Observe OpenAI SSE without buffering or rewriting the bytes sent to the client.
import { Transform } from 'node:stream';
import { readProbeError } from './credit-health.mjs';

export function observeSseHealth({ failure, success }) {
  const decoder = new TextDecoder();
  let pending = '', done = false, usable = false, failed = false;
  const fail = () => { if (!failed) { failed = true; failure(); } };
  const inspect = event => {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') { done = true; return; }
    try {
      const payload = JSON.parse(data);
      if (readProbeError(payload)) return fail();
      for (const choice of payload.choices ?? []) {
        const delta = choice.delta ?? {};
        if ((typeof delta.content === 'string' && delta.content.trim()) || delta.tool_calls?.length) usable = true;
      }
    } catch { fail(); }
  };
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (!failed) {
        pending += decoder.decode(chunk, { stream: true });
        let match;
        while ((match = /\r?\n\r?\n/.exec(pending))) {
          inspect(pending.slice(0, match.index));
          pending = pending.slice(match.index + match[0].length);
        }
        // A malformed/oversized event invalidates evidence, not the client stream.
        if (pending.length > 65536) { pending = ''; fail(); }
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (!failed) {
        pending += decoder.decode();
        if (pending.trim()) inspect(pending);
        if (done && usable && !failed) success(); else fail();
      }
      callback();
    },
  });
}
