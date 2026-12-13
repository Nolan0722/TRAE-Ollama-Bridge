const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const { elevatorAvailable, waitForElevator } = require('../service-control');
const { installService } = require('../scripts/install-elevated-service');

test('installer starts new, running and already stopped services on the configured port', () => {
  for (const state of ['new', 'running', 'stopped']) {
    const calls = [];
    class Service extends EventEmitter {
      constructor(config) {
        super();
        assert.deepEqual(config.env, [{ name: 'ELEVATOR_PORT', value: '55123' }]);
      }
      install() { this.emit(state === 'new' ? 'install' : 'alreadyinstalled'); }
      stop() {
        calls.push('stop');
        this.emit(state === 'running' ? 'stop' : 'alreadystopped');
      }
      start() { calls.push('start'); }
    }
    installService(Service, 55123);
    assert.deepEqual(calls, state === 'new' ? ['start'] : ['stop', 'start']);
  }
  assert.throws(() => installService(null, 65536), /Invalid ELEVATOR_PORT/);
});

test('health probe checks service identity and waits for delayed startup', async t => {
  let attempts = 0;
  const server = http.createServer((req, res) => {
    attempts++;
    res.end(JSON.stringify({
      ok: true,
      service: attempts <= 2 ? 'another application' : 'TRAE-Ollama-Bridge-Elevator',
      port,
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(await elevatorAvailable(port), false);
  assert.equal(await waitForElevator(port, true, 2000), true);
  assert.equal(attempts, 3);
});
