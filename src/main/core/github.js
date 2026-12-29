const fs = require('fs');

// Las versiones nuevas de Bloque salen de los releases públicos de su repo.

const { bloqueGithub = {} } = require('../../../package.json');

const REPO = bloqueGithub.releases || '';
const API = 'https://api.github.com';

class GithubReleases {
  async api(url, { accept = 'application/vnd.github+json' } = {}) {
    return fetch(url.startsWith('http') ? url : `${API}${url}`, {
      headers: { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Bloque' },
    });
  }

  // La versión más nueva para esta compu (key = "darwin-arm64", "win32-x64"...).
  async latest(key, { beta = false } = {}) {
    if (!REPO) return null;
    const res = await this.api(`/repos/${REPO}/releases?per_page=20`);
    if (!res.ok) return null;
    const releases = (await res.json()).filter((r) => !r.draft && (beta || !r.prerelease));
    for (const release of releases) {
      const asset = release.assets.find((a) => a.name.endsWith(`-${key}.zip`));
      if (!asset) continue;
      return {
        version: release.tag_name.replace(/^v/, ''),
        file: asset.name,
        size: asset.size,
        sha256: asset.digest && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null,
        assetUrl: asset.url,
        notes: release.body || '',
        by: 'GitHub',
        at: release.published_at,
        github: true,
      };
    }
    return null;
  }

  async download(info, dest) {
    const res = await this.api(info.assetUrl, { accept: 'application/octet-stream' });
    if (!res.ok) throw new Error(`No se pudo bajar la actualización (GitHub ${res.status}).`);
    const tmp = `${dest}.bajando`;
    await fs.promises.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
    await fs.promises.rename(tmp, dest);
  }
}

module.exports = { GithubReleases };
