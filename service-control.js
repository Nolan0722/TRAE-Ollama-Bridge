const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const fetch = require('node-fetch');

async function elevatorAvailable(port, timeoutMs = 800) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/health', {
      signal: controller.signal, redirect: 'error',
    });
    if (!response.ok) return false;
    const health = await response.json();
    return health.ok === true && health.service === 'TRAE-Ollama-Bridge-Elevator' && health.port === port;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Run Node directly through UAC. Keep paths out of the PowerShell source.
async function runServiceScript(action, port) {
  const script = path.join(__dirname, 'scripts', action + '-elevated-service.js');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$arguments = [char]34 + $env:BRIDGE_SCRIPT + [char]34 + ' ' + $env:BRIDGE_PORT_ARG",
    '$child = Start-Process -FilePath $env:BRIDGE_NODE -ArgumentList $arguments -Verb RunAs -Wait -PassThru',
    'exit $child.ExitCode',
  ].join('\n');
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    env: { ...process.env, BRIDGE_NODE: process.execPath, BRIDGE_SCRIPT: script, BRIDGE_PORT_ARG: String(port) },
  });
}

async function waitForElevator(port, running, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await elevatorAvailable(port) === running) return true;
    await delay(250);
  } while (Date.now() < deadline);
  return false;
}

module.exports = { elevatorAvailable, runServiceScript, waitForElevator };
