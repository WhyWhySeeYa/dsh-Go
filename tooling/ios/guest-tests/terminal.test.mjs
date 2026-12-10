import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as next } from 'node:timers/promises';
import { createNativeGuestChannel } from '../../../runtime/ios/guest/native-channel.mjs';
import { GuestProvider } from '../../../runtime/ios/guest/provider.mjs';

const exited = { error: 0, exitCode: 7, abandoned: false, resourcesSettled: true };
const blocked = () => Object.assign(new Error('would block'), { errno: constants.errno.EAGAIN });

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ios-pty-')));
  t.after(() => rmSync(base, { recursive: true }));
  const [workspace, cwd, outside, temporaryRoot] = ['work', 'work/session', 'outside', 'temp'].map(name => join(base, name));
  for (const directory of [workspace, cwd, outside, temporaryRoot]) mkdirSync(directory);
  const started = [];
  const controls = [];
  let id = 0n, callback, writeCount = 0;
  const native = {
    start(request, onEvent) { started.push(request); callback = onEvent; writeCount = 0; return ++id; },
    status() { return { state: 'ready' }; },
    stdinWrite(token, bytes) {
      assert.equal(token, id);
      if (++writeCount === 1) throw blocked();
      const written = Math.min(bytes.length, 2);
      controls.push(['write', Buffer.from(bytes.subarray(0, written))]);
      return written;
    },
    stdinClose() { assert.fail('interactive PTY has no stdin half-close'); },
    ack(token, stream, end) { assert.equal(token, id); controls.push(['ack', stream, end]); },
    resize(token, cols, rows) { assert.equal(token, id); controls.push(['resize', cols, rows]); },
    cancel(token) { assert.equal(token, id); controls.push(['cancel']); },
    kill(token) { assert.equal(token, id); controls.push(['kill']); },
    abandon(token) { assert.equal(token, id); controls.push(['abandon']); },
  };
  const provider = new GuestProvider({ temporaryRoot, channel: createNativeGuestChannel(native, { root: '/fake-root' }),
    readMetadata: () => ({ v: 1, source: 'ios-native-owner', state: 'ready', installed: 'present', available: true,
      enforcement: 'partial', python: 'unknown' }) });
  const open = (patch = {}) => provider.spawnTerminal({ argv: ['/bin/sh', '-i'], cwd, cols: 80, rows: 24,
    terminalType: 'xterm-256color', graceMs: 500, ...patch }, [workspace]);
  return { provider, open, native, started, controls, cwd, outside, temporaryRoot,
    emit(type, properties = {}) { callback({ type, id, ...properties }); },
  };
}

async function boot(f) {
  const opened = f.open();
  await next();
  f.emit('started', { pid: 12 });
  return opened;
}

test('guest shell preserves PTY byte order, backing dimensions and real settlement', async t => {
  const f = fixture(t);
  const handle = await boot(f), chunks = [];
  handle.output.on('data', bytes => chunks.push(bytes));
  assert.equal(handle.pid, 12);
  assert.deepEqual(f.started[0].terminal, { cols: 80, rows: 24 });
  assert.equal(f.started[0].workspace, f.cwd);
  assert.equal(f.started[0].temporary, f.temporaryRoot);
  assert.equal(f.started[0].rootWritable, false);
  assert.deepEqual(f.started[0].argv, ['/bin/sh', '-i']);
  f.emit('stdout', { data: Buffer.from('# '), end: 2n });
  await Promise.all([handle.write('你好\x03\r'), handle.resize(111, 37)]);
  assert.deepEqual(f.controls[0], ['ack', 1, 2n]);
  assert.deepEqual(f.controls.at(-1), ['resize', 111, 37]);
  assert.deepEqual(Buffer.concat(f.controls.slice(1, -1).map(([, bytes]) => bytes)), Buffer.from('你好\x03\r'));
  assert.equal(Buffer.concat(chunks).toString(), '# ');
  f.emit('exit', exited);
  assert.deepEqual(await handle.done, { exitCode: 7, signal: null });
  const again = await boot(f);
  const closing = again.terminate();
  assert.deepEqual(f.controls.at(-1), ['cancel']);
  f.emit('exit', { ...exited, abandoned: true });
  await closing;
  await f.provider.dispose();
});

test('guest terminal refuses another job and unauthorised workspaces', async t => {
  const f = fixture(t);
  const link = join(f.cwd, 'escape');
  symlinkSync(f.outside, link);
  await assert.rejects(f.open({ cwd: link }), { code: 'EACCES' });
  await assert.rejects(f.open({ argv: ['/bin/sh', '-c', 'echo no'] }), { code: 'ERR_IOS_GUEST_SHELL' });
  await assert.rejects(f.open({ cols: 501 }), RangeError);
  const terminal = await boot(f);
  await assert.rejects(f.open(), { code: 'ERR_IOS_GUEST_TERMINAL_BUSY' });
  const command = f.provider.execute({ decision: { route: 'linux' }, argv: ['sh', '-c', 'true'], cwd: f.cwd,
    policy: { mode: 'workspace-write', workspaceRoot: f.cwd }, env: {}, graceMs: 500, output() {} });
  await assert.rejects(command, { code: 'ERR_IOS_GUEST_TERMINAL_BUSY' });
  assert.equal(f.started.length, 1);
  f.emit('exit', exited);
  await terminal.done;
});

test('terminal allocation abort cancels native job without charging output ACK', async t => {
  const f = fixture(t), controller = new AbortController();
  const opened = f.open({ signal: controller.signal });
  const rejected = assert.rejects(opened, { name: 'AbortError' });
  await next();
  controller.abort();
  assert.deepEqual(f.controls, [['cancel']]);
  f.emit('exit', { ...exited, abandoned: true });
  await rejected;
  await f.provider.dispose();
});
