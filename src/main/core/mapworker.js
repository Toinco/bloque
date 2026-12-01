const fs = require('fs');
const path = require('path');
const { parentPort } = require('worker_threads');
const region = require('./region');
const png = require('./png');

// Dibuja las imágenes del mapa en un hilo aparte: cada región lleva un cuarto
// de segundo y, en el hilo principal, frenaba toda la app mientras tanto.

const SMALL = 4; // la versión chica (para ver de lejos) mide 512 / 4

async function write(file, data) {
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.promises.writeFile(tmp, data);
  await fs.promises.rename(tmp, file);
}

// file: la región; cache/small: las dos imágenes; stampFile/stamp: de qué
// versión de la región son. Sin `file`, solo arma la versión chica.
async function draw({ file, cache, small, stampFile, stamp }) {
  await fs.promises.mkdir(path.dirname(cache), { recursive: true });
  const rgba = file ? (await region.renderRegion(file)).rgba : png.decode(await fs.promises.readFile(cache)).rgba;
  const little = png.downscale(rgba, 512, 512, SMALL);
  await write(small, png.encode(little.rgba, little.width, little.height));
  if (!file) return;
  await write(cache, png.encode(rgba, 512, 512));
  await write(stampFile, stamp);
}

if (parentPort) {
  parentPort.on('message', ({ job, task }) => {
    draw(task).then(
      () => parentPort.postMessage({ job }),
      (err) => parentPort.postMessage({ job, error: err.message }),
    );
  });
}

module.exports = { draw };
