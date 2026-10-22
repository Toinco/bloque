const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// Tailscale como camino alternativo a playit: si la compu tiene Tailscale
// instalado y conectado, los amigos que están en la misma "red" de Tailscale
// pueden entrar con la dirección 100.x.y.z aunque playit falle.

const CANDIDATES = {
  darwin: ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale'],
  win32: ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'],
  linux: ['/usr/bin/tailscale', '/usr/local/bin/tailscale'],
};

function binary() {
  return (CANDIDATES[process.platform] || []).find((p) => fs.existsSync(p)) || null;
}

async function status() {
  const bin = binary();
  if (!bin) return { installed: false };
  try {
    const { stdout } = await execFileAsync(bin, ['status', '--json'], { timeout: 6000, windowsHide: true });
    const data = JSON.parse(stdout);
    const self = data.Self || {};
    const ip = (self.TailscaleIPs || []).find((a) => /^100\./.test(a)) || null;
    return {
      installed: true,
      running: data.BackendState === 'Running',
      ip,
      name: self.DNSName ? self.DNSName.replace(/\.$/, '') : null,
      peers: Object.values(data.Peer || {}).filter((p) => p.Online).length,
    };
  } catch {
    return { installed: true, running: false };
  }
}

module.exports = { status, DOWNLOAD: 'https://tailscale.com/download' };
