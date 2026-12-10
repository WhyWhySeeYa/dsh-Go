import { constants } from 'node:os';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { deliverGuestOutput } from './delivery.mjs';

const maxInput = 65536;
const endedError = () => Object.assign(new Error('iOS guest terminal has exited'), { code: 'EPIPE' });

export function terminalSize(cols, rows) {
  if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 1 || rows > 200) {
    throw new RangeError('iOS guest terminal requires 2–500 columns and 1–200 rows');
  }
  return { cols, rows };
}

export async function openGuestTerminal(queue, request, { signal, graceMs }) {
  signal?.throwIfAborted();
  const output = new PassThrough();
  const stop = new AbortController();
  const ready = Promise.withResolvers();
  const abortStart = () => {
    stop.abort(signal.reason);
    ready.reject(signal.reason);
  };
  signal?.addEventListener('abort', abortStart, { once: true });
  let operation, exited = false;
  let controls = Promise.resolve();
  const serialize = action => {
    const pending = controls.then(() => {
      if (exited || stop.signal.aborted) throw endedError();
      return action();
    });
    controls = pending.catch(() => {});
    return pending;
  };

  let pid, done;
  try {
    const completion = queue.execute(request, {
      signal: stop.signal, graceMs,
      output: (_stream, bytes, deliverySignal) => deliverGuestOutput(output, bytes, deliverySignal),
      onOperation(value) {
        operation = value;
        value.started.then(ready.resolve, ready.reject);
      },
    });
    completion.catch(ready.reject);
    done = completion.then(result => {
      if (result.terminalError) throw result.terminalError;
      return { exitCode: result.exitCode, signal: result.signal };
    }, error => {
      // Closing a live terminal is a normal lifecycle transition, but only
      // after SerialGuestChannel has confirmed native resource settlement.
      if (stop.signal.aborted && error.name === 'AbortError') return { exitCode: null, signal: null };
      throw error;
    }).finally(() => { exited = true; output.end(); });
    done.catch(() => {});
    pid = await ready.promise;
    signal?.throwIfAborted();
  } catch (error) {
    // Do not release the exclusive slot merely because allocation failed.
    // The operation (if dispatched) still owns native settlement.
    if (done) await done.catch(() => {});
    else output.end();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abortStart);
  }

  return Object.freeze({
    pid, output, done,
    write(text) {
      if (typeof text !== 'string' || Buffer.byteLength(text) > maxInput) throw new RangeError('iOS guest terminal input exceeds 64 KiB');
      const bytes = Buffer.from(text);
      return serialize(async () => {
        let offset = 0;
        let lastProgress = performance.now();
        while (offset < bytes.length) {
          if (exited || stop.signal.aborted) throw endedError();
          const chunk = bytes.subarray(offset, offset + 4096);
          try {
            const written = operation.write(chunk);
            if (!Number.isInteger(written) || written <= 0 || written > chunk.length) throw new Error('Invalid iOS terminal write progress');
            offset += written;
            lastProgress = performance.now();
          } catch (error) {
            if (error.errno !== constants.errno.EAGAIN) throw error;
            if (performance.now() - lastProgress >= 2000) {
              throw Object.assign(new Error('iOS guest terminal is not consuming input'), { code: 'ETIMEDOUT' });
            }
            await delay(5, undefined, { signal: stop.signal });
          }
        }
      });
    },
    resize(cols, rows) {
      terminalSize(cols, rows);
      return serialize(() => operation.resize(cols, rows));
    },
    // Unknown is not idle. Ctrl-C and other interactive keys go through the
    // guest's own line discipline; no guest PID is passed to a host signal API.
    async inspectActivity() { return { state: exited ? 'idle' : 'unknown', revision: exited ? 1 : 0 }; },
    async inspectForeground() { return undefined; },
    async signalForeground() { throw new Error('Use terminal control keys to signal the iOS guest'); },
    async terminate() {
      if (!exited) stop.abort();
      try { await done; } finally { await controls; }
    },
  });
}
