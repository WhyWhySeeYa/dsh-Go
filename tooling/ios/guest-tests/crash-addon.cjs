const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const native = require(process.argv[2]);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-addon-resume-'));
const root = path.join(base, 'rootfs');
fs.mkdirSync(root);
const request = {
  root, cwd: '/workspace',
  workspace: '/synthetic/workspace', temporary: '/synthetic/temp',
  argv: ['/bin/true'], env: [], protectedPaths: ['/synthetic/private'],
  readOnly: true,
};
(async () => {
  const nativeError = errno => ({ code: 'ERR_IOS_GUEST_NATIVE', errno });
  const { EINVAL, EAGAIN, ESTALE, ENOTSUP, ENOTTY } = os.constants.errno;
  for (const terminal of [undefined, null, [], {}, { cols: '80', rows: 24 }, { cols: 1, rows: 1 },
    { cols: 501, rows: 1 }, { cols: 80.5, rows: 24 }, { cols: 80, rows: 0 }, { cols: 2, rows: 201 },
    { cols: 80, rows: NaN }, { cols: Infinity, rows: 24 }]) {
    assert.throws(() => native.start({ ...request, terminal }, () => {}), nativeError(EINVAL));
  }
  for (const options of [{}, { terminal: { cols: 2, rows: 1 }, rootWritable: false },
    { terminal: { cols: 500, rows: 200 } }]) {
    const seen = [];
    const exit = await new Promise(resolve => {
      const id = native.start({ ...request, ...options }, event => {
        seen.push(event.type);
        if (event.type === 'exit') resolve(event);
      });
      // initialize fails before a native id exists. None of these operations
      // may reach the abort-on-use backend or defer a PTY stdinClose.
      if (options.terminal) {
        assert.throws(() => native.stdinClose(id), nativeError(ENOTSUP));
        assert.throws(() => native.resize(id, 80, 24.5), nativeError(EINVAL));
        assert.throws(() => native.resize(id, 80, 24), nativeError(EAGAIN));
      } else {
        assert.throws(() => native.resize(id, 80, 24), nativeError(ENOTTY));
      }
    });
    assert.throws(() => native.resize(exit.id, 80, 24), nativeError(ESTALE));
    assert.deepEqual(seen, ['exit']);
    assert.equal(exit.errorCode, 'ios_guest_suspended');
    assert.ok(exit.error > 0);
    assert.equal(exit.resourcesSettled, true);
    assert.equal(exit.abandoned, false);
    assert.equal(native.status().state, 'cold');
    assert.equal(fs.existsSync(path.join(base, 'active-task')), false);
  }
  console.log('PASS: real N-API rejects invalid terminal controls and retains ios_guest_suspended for pipes and PTYs');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(base, { recursive: true, force: true }));
