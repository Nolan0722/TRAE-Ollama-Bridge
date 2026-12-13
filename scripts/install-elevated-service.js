const fs = require('fs');
const path = require('path');
function installService(Service, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid ELEVATOR_PORT');
  const svc = new Service({
    name: 'TRAEBridgeElevator',
    description: 'Privileged helper to install CA, write hosts, and enable 443->PORT portproxy',
    script: path.join(__dirname, '..', 'elevated-service.js'),
    env: [{ name: 'ELEVATOR_PORT', value: String(port) }],
  });

  svc.on('install', () => svc.start());
  svc.on('alreadyinstalled', () => svc.stop());
  svc.on('stop', () => svc.start());
  svc.on('alreadystopped', () => svc.start());
  svc.on('start', () => console.log('Service started'));
  svc.on('error', (error) => {
    console.error('Service error:', error);
    process.exitCode = 1;
  });
  svc.install();
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const targetDir = path.join(process.env.ProgramData || 'C:/ProgramData', 'TRAEBridgeElevator');
  fs.mkdirSync(targetDir, { recursive: true });
  process.chdir(targetDir);
  installService(require('node-windows').Service, Number(process.argv[2] || process.env.ELEVATOR_PORT || 55055));
}

module.exports = { installService };
