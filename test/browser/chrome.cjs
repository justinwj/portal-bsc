const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const browserExecutable = process.env.PORTAL_TEST_CHROME || (process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');

async function until(check, message) {
  const deadline = Date.now() + 15_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(message);
}

async function launchChrome() {
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(join(temp, 'portal-queue-chrome-'));
  const chrome = spawn(browserExecutable, [
    '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--no-proxy-server', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let startupError, stderr = '', sequence = 0, socket;
  const exited = new Promise(resolve => chrome.once('close', resolve));
  chrome.on('error', error => { startupError = error; });
  chrome.stderr.on('data', output => { stderr = (stderr + output).slice(-2000); });

  async function close() {
    socket?.close();
    chrome.kill();
    await exited;
    assert.equal(dirname(await realpath(profile)), temp);
    await rm(profile, { recursive: true, force: true, maxRetries: 6 });
  }

  try {
    const debug = await until(async () => {
      if (startupError) throw startupError;
      if (chrome.exitCode !== null) throw Error('Chrome exited during startup\n' + stderr);
      try {
        return await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }, 'Chrome DevTools did not start');
    const [port, path] = debug.trim().split(/\r?\n/);
    socket = new WebSocket('ws://127.0.0.1:' + port + path);
    await once(socket, 'open');

    const requests = new Map();
    socket.addEventListener('message', ({ data }) => {
      const { id, result, error } = JSON.parse(data);
      const pending = requests.get(id);
      if (!pending) return;
      requests.delete(id);
      if (error) pending.reject(Error(error.message));
      else pending.resolve(result);
    });
    socket.addEventListener('close', () => {
      for (const { reject } of requests.values()) reject(Error('Chrome DevTools disconnected'));
      requests.clear();
    });

    function call(method, params = {}, sessionId) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        requests.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    }

    async function page(targetId) {
      const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      const send = (method, params) => call(method, params, sessionId);
      async function evaluate(expression) {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.ok(!exceptionDetails, exceptionDetails?.exception?.description || 'Browser evaluation failed');
        return result.value;
      }
      return { targetId, send, evaluate, close: () => call('Target.closeTarget', { targetId }) };
    }

    return { call, page, close };
  } catch (error) {
    await close();
    throw error;
  }
}


module.exports = { launchChrome, until };
