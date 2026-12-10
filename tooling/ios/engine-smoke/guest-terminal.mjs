// Drive the same public local terminal RPCs and duplex mux as dsh_client.
// This is part of guest-drive, not a standalone host shell or an addon shim.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { observeMux, safeError } from './guest-diagnostics.mjs';

const initial = { cols: 80, rows: 24 };
const prompt = /[#$] *$/u;
const marker = name => `printf '\\n%s%s\\n' DSH_PTY_ ${name}`;
const saw = (text, name) => text.includes(`\nDSH_PTY_${name}\n`);

// The marker is emitted by the foreground job, not by the interactive shell.
// exec keeps sleep in that job's process group, so ETX sent even at the
// marker/exec boundary still interrupts the foreground job, not the shell.
const foregroundSleep = `/bin/sh -c "${marker('SLEEP_READY')}; exec /bin/sleep 90"`;

export async function runGuestTerminal({ WebSocket, baseUrl, login, diagnostic, sessionId, version, evidence }) {
  const updates = new EventEmitter();
  evidence.layer = 'iOS engine terminal RPC/mux → DshGuestBridge native PTY → installed iSH Alpine';
  evidence.checks = [];
  const record = name => evidence.checks.push(name);
  let socket, rpc, terminal, activeId;
  const send = frame => socket.send(JSON.stringify({ streamId: terminal.id, ...frame }));
  const command = value => {
    const sequence = ++terminal.sent;
    send({ type: 'item', value: { ...value, sequence } });
    return sequence;
  };
  const write = data => command({ type: 'write', data });
  // Test incremental output, not the screen baseline or the command's input
  // echo. Split the marker in the typed printf so only execution emits it.
  const textSince = offset => stripVTControlCharacters(terminal.output.slice(offset)).replaceAll('\r\n', '\n');
  async function wait(stage, predicate) {
    evidence.stage = stage;
    const signal = AbortSignal.timeout(20_000);
    for (;;) {
      if (diagnostic.error) throw diagnostic.error;
      assert.notEqual(terminal.info?.state, 'failed');
      if (predicate()) return;
      assert.equal(terminal.ended, false, 'terminal stream ended prematurely');
      await once(updates, 'update', { signal });
    }
  }
  const close = () => rpc('terminal/close', { agentId: sessionId, id: activeId });
  async function open(stage) {
    evidence.stage = stage;
    activeId = randomUUID();
    terminal = { id: activeId, sent: 0, acked: 0, output: '', ended: false };
    const info = await rpc('terminal/create', { agentId: sessionId, request: { id: activeId, ...initial } });
    assert.equal(info.id, activeId);
    assert.equal(info.state, 'running');
    send({ type: 'open', endpoint: 'terminal/attach', payload: { args: { agentId: sessionId, id: activeId } } });
    await wait(`${stage}-prompt`, () => terminal.info && prompt.test(textSince(0)));
    assert.equal(terminal.info.state, 'running');
    assert.equal(terminal.writable, true);
    record(`${stage}: create, attach and live prompt`);
  }
  async function closeAndVerify(stage) {
    evidence.stage = stage;
    await close();
    activeId = undefined;
    await wait(stage, () => terminal.ended);
    const listed = await rpc('terminal/list', { sessionId });
    assert.equal(listed.some(info => info.id === terminal.id), false);
    record(`${stage}: closed and absent from terminal/list`);
  }
  async function writeAndObserve(stage, data, observed, offset = terminal.output.length) {
    evidence.stage = stage;
    const sequence = write(data);
    await wait(stage, () => terminal.acked === sequence && observed(textSince(offset)));
    record(`${stage}: guest output and input acknowledgement`);
  }
  const probe = (stage, expression, name) =>
    writeAndObserve(stage, `${expression} && ${marker(name)}\r`, text => saw(text, name));

  try {
    const auth = await login();
    rpc = auth.rpc;
    evidence.stage = 'mux';
    diagnostic.setPhase('opening_mux');
    socket = new WebSocket(baseUrl.replace('http:', 'ws:') + '/api/remote.mux', {
      headers: { Cookie: auth.cookie }, handshakeTimeout: 30_000, maxPayload: 256 * 1024,
    });
    observeMux(socket, diagnostic, {
      onFailure: () => updates.emit('update'),
      onFrame(frame) {
        if (frame.streamId !== terminal?.id) return;
        if (frame.type === 'end') terminal.ended = true;
        if (frame.type === 'item') {
          const value = frame.value;
          if (value.type === 'snapshot' || value.type === 'state') {
            assert.equal(value.info.id, terminal.id);
            assert.equal(terminal.info === undefined, value.type === 'snapshot');
            terminal.info = value.info;
            terminal.writable = value.writable;
          } else assert.ok(terminal.info, 'expected a snapshot first');
          if (value.type === 'snapshot') {
            assert.equal(typeof value.screen, 'string');
            assert.ok(Number.isSafeInteger(value.sequence));
            terminal.output = value.screen;
            terminal.outputSequence = value.sequence;
          } else if (value.type === 'output') {
            assert.equal(value.sequence, ++terminal.outputSequence);
            assert.equal(typeof value.data, 'string');
            terminal.output += value.data;
          } else if (value.type === 'ack') {
            assert.equal(value.sequence, ++terminal.acked);
            assert.ok(value.sequence <= terminal.sent);
            assert.equal(value.refusal, undefined);
          }
          assert.ok(terminal.output.length <= 64 * 1024, 'unexpected terminal output volume');
        }
        updates.emit('update');
      },
    });
    await once(socket, 'open', { signal: AbortSignal.timeout(30_000) });

    await open('create');
    await writeAndObserve('input-echo', 'test -t ', text => text.includes('test -t '));
    const guestCheck = `0 && test -t 1 && test -t 2 && test "$(uname -s)" = Linux && test "$(cat /etc/alpine-release)" = '${version}'`;
    await probe('alpine-tty', guestCheck, 'ALPINE_TTY');
    await probe('readonly-root', String.raw`awk '$2=="/" && $4 ~ /^ro(,|$)/ { ok=1 } END { exit !ok }' /proc/mounts`, 'READONLY_ROOT');
    await probe('initial-size', 'test "$(stty size)" = "24 80" && dsh_smoke_shell=$$', 'INITIAL_SIZE');

    for (const [cols, rows] of [[111, 37], [93, 29]]) {
      // Queue the write immediately behind resize, not after its ack. Test
      // each size in the guest before enqueuing the next resize.
      evidence.stage = 'resize';
      command({ type: 'resize', cols, rows });
      await probe(`resize-${cols}x${rows}`, `test "$(stty size)" = "${rows} ${cols}"`, `SIZE_${cols}_${rows}`);
    }
    await writeAndObserve('foreground-sleep', foregroundSleep + '\r', text => saw(text, 'SLEEP_READY'));
    await writeAndObserve('ctrl-c-prompt', '\x03', text => prompt.test(text));
    await probe('ctrl-c-status', 'test "$?" -eq 130 && test "$$" = "$dsh_smoke_shell"', 'INTERRUPTED');

    evidence.stage = 'shell-exit';
    write('exit 7\r');
    await wait('shell-exit', () => terminal.info.state === 'exited');
    assert.equal(terminal.info.exitCode, 7);
    assert.equal(terminal.writable, false);
    record('shell-exit: exit code and read-only state');
    await closeAndVerify('close-exited');
    await open('reopen');
    await probe('reopened-tty', 'test -t 0 && test -t 1', 'REOPENED');
    await closeAndVerify('close-live');
    assert.ifError(diagnostic.error);
    evidence.stage = 'complete';
    evidence.status = 'PASS';
    diagnostic.setPhase('complete');
  } catch (error) {
    throw diagnostic.fail('round-error', error);
  } finally {
    diagnostic.beginCleanup();
    // A create can have committed even if its response failed. Use the known
    // identity to try closing it before the harness shuts down the engine.
    if (activeId !== undefined) {
      try { await close(); } catch (error) { evidence.cleanupError = safeError(error); }
    }
    socket?.terminate();
  }
}
