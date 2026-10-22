// Dibujos en pixel art generados en el momento: un bloque por tipo de server y
// un paisaje distinto para cada server. Todo sale como SVG, así se ve nítido en
// cualquier tamaño y no hacen falta imágenes aparte.

(() => {
  // Generador de números pseudoaleatorios con semilla: el mismo server siempre
  // tiene el mismo paisaje y la misma textura.
  function rng(seedText) {
    let h = 2166136261;
    for (const ch of String(seedText)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    return () => {
      h = Math.imul(h ^ (h >>> 15), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      h ^= h >>> 16;
      return (h >>> 0) / 4294967296;
    };
  }

  const pick = (rand, list) => list[Math.floor(rand() * list.length)];

  function svg(width, height, cells) {
    const rects = cells
      .filter((c) => c.color)
      .map((c) => `<rect x="${c.x}" y="${c.y}" width="${c.w || 1}" height="${c.h || 1}" fill="${c.color}"/>`)
      .join('');
    const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" shape-rendering="crispEdges">${rects}</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  }

  // Cada bloque es una grilla de 8x8 con su propia paleta.
  const BLOCKS = {
    vanilla(x, y, rand) {
      const grass = ['#5fbf4a', '#53a83f', '#6fcf57', '#4a9a38'];
      const dirt = ['#8a5a36', '#7a4e2e', '#946240', '#6e4428'];
      const drip = y === 2 && rand() < 0.45;
      return y < 2 || drip ? pick(rand, grass) : pick(rand, dirt);
    },
    paper(x, y, rand) {
      const base = ['#f4f1e8', '#ebe6d8', '#f8f6ef'];
      if (y > 0 && y < 7 && y % 2 === 0 && x > 0 && x < 7) return pick(rand, ['#b9c3d6', '#a9b5cc']);
      return pick(rand, base);
    },
    fabric(x, y, rand) {
      const weave = (x + y) % 2 === 0 ? ['#d8c39a', '#cdb68a'] : ['#b89c6c', '#a98d5e'];
      if (x === 0 || y === 0 || x === 7 || y === 7) return pick(rand, ['#8c6f45', '#7d6240']);
      return pick(rand, weave);
    },
    forge(x, y, rand) {
      // Un yunque: oscuro, con la base más ancha.
      const iron = ['#4a4f58', '#3e434b', '#555b65'];
      const shape = [
        '########',
        '########',
        '.######.',
        '...##...',
        '...##...',
        '..####..',
        '.######.',
        '########',
      ];
      return shape[y][x] === '#' ? pick(rand, iron) : null;
    },
    neoforge(x, y, rand) {
      const fox = ['#e8853a', '#d9762c', '#f0954a'];
      const dark = ['#b3561c', '#a54d17'];
      const shape = [
        '#......#',
        '##....##',
        '########',
        '#.####.#',
        '########',
        '.######.',
        '..####..',
        '...##...',
      ];
      if (shape[y][x] !== '#') return null;
      return y === 3 && (x === 2 || x === 5) ? '#2a1a10' : y > 4 ? pick(rand, dark) : pick(rand, fox);
    },
    purpur(x, y, rand) {
      // Bloque de purpur: violeta con su borde en cuadritos.
      const edge = x === 0 || y === 0 || x === 7 || y === 7 || x === 3 || y === 3;
      return edge ? pick(rand, ['#7e5a8e', '#734f82']) : pick(rand, ['#a97fb9', '#b48cc4', '#9d72ad']);
    },
    folia(x, y, rand) {
      // Hojas: muchas regiones verdes trabajando a la vez.
      if ((x + y * 3) % 7 === 0) return null;
      return pick(rand, ['#3f8f3a', '#4aa043', '#357a31', '#5bb352']);
    },
    velocity(x, y, rand) {
      // Un portal: varias puertas, una sola entrada.
      const frame = x === 0 || x === 7 || y === 0 || y === 7;
      if (frame) return pick(rand, ['#1b1530', '#241d3d']);
      return pick(rand, ['#6c4ce0', '#7e5cf0', '#5a3cc8', '#9a7cff']);
    },
  };

  function blockIcon(type, seed = type) {
    const draw = BLOCKS[type] || BLOCKS.vanilla;
    const rand = rng(`${type}:${seed}`);
    const cells = [];
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) cells.push({ x, y, color: draw(x, y, rand) });
    return svg(8, 8, cells);
  }

  // Paisaje de colinas: pasto, tierra, piedra y algún árbol. De día o de noche.
  function landscape(seed, { day = false } = {}) {
    const rand = rng(`paisaje:${seed}`);
    const width = 140;
    const height = 24;
    const cells = [];

    for (let y = 0; y < height; y++) {
      const t = y / height;
      const color = day
        ? `rgb(${Math.round(110 + 80 * t)},${Math.round(180 + 50 * t)},${Math.round(240 + 10 * t)})`
        : `rgb(${Math.round(10 + 25 * t)},${Math.round(14 + 30 * t)},${Math.round(36 + 50 * t)})`;
      cells.push({ x: 0, y, w: width, color });
    }

    if (day) {
      cells.push({ x: 118, y: 3, w: 4, h: 4, color: '#fff3b0' });
      for (let i = 0; i < 4; i++) {
        const cx = Math.floor(rand() * (width - 12));
        const cy = 2 + Math.floor(rand() * 5);
        cells.push({ x: cx, y: cy, w: 8 + Math.floor(rand() * 6), h: 2, color: 'rgba(255,255,255,0.85)' });
      }
    } else {
      cells.push({ x: 118, y: 3, w: 3, h: 3, color: '#e9edf5' });
      for (let i = 0; i < 26; i++) {
        cells.push({ x: Math.floor(rand() * width), y: Math.floor(rand() * 11), color: rand() < 0.3 ? '#ffffff' : 'rgba(255,255,255,0.55)' });
      }
    }

    // Altura del terreno con ruido suave.
    let level = 15 + Math.floor(rand() * 3);
    const tops = [];
    for (let x = 0; x < width; x++) {
      if (rand() < 0.3) level += rand() < 0.5 ? -1 : 1;
      level = Math.max(12, Math.min(19, level));
      tops.push(level);
    }

    const shade = (colors) => (day ? colors[0] : colors[1]);
    for (let x = 0; x < width; x++) {
      const top = tops[x];
      cells.push({ x, y: top, color: shade(['#5fbf4a', '#2f6b28']) });
      cells.push({ x, y: top + 1, color: shade(['#4a9a38', '#245520']) });
      for (let y = top + 2; y < height; y++) {
        const deep = y > top + 4;
        const stone = deep && rand() < 0.75;
        cells.push({
          x,
          y,
          color: stone ? shade([pick(rand, ['#8d8d8d', '#7d7d7d']), '#3a3d44']) : shade([pick(rand, ['#8a5a36', '#7a4e2e']), '#3d2817']),
        });
      }
    }

    // Árboles.
    for (let i = 0; i < 7; i++) {
      const x = 4 + Math.floor(rand() * (width - 8));
      const top = tops[x];
      for (let h = 1; h <= 3; h++) cells.push({ x, y: top - h, color: shade(['#6b4a2b', '#3a2817']) });
      cells.push({ x: x - 2, y: top - 6, w: 5, h: 3, color: shade(['#3f8f35', '#1d4a1a']) });
      cells.push({ x: x - 1, y: top - 7, w: 3, h: 1, color: shade(['#4ea83a', '#245520']) });
    }

    return svg(width, height, cells);
  }

  // Una cara de 8x8 para cada jugador, con colores que salen de su nombre.
  function face(name) {
    const rand = rng(`cara:${String(name).toLowerCase()}`);
    const skin = pick(rand, ['#f2c6a0', '#e0ac7e', '#c68a5e', '#9a6440', '#6e4428']);
    const hair = pick(rand, ['#3b2a1a', '#6b4a2b', '#d9b36a', '#1d1d1d', '#a2462a', '#e8e0d0']);
    const eyes = pick(rand, ['#3b5bdb', '#2f9e44', '#5c3d2e', '#7048e8', '#1c7ed6']);
    const shirt = pick(rand, ['#2f9e9e', '#5f3dc4', '#c92a2a', '#2b8a3e', '#e67700']);
    const cells = [];
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        let color = skin;
        if (y < 2 || (y === 2 && (x === 0 || x === 7))) color = hair;
        if (y === 4 && (x === 1 || x === 5)) color = '#ffffff';
        if (y === 4 && (x === 2 || x === 6)) color = eyes;
        if (y === 6 && x >= 3 && x <= 4) color = '#8a4b3a';
        if (y === 7) color = shirt;
        cells.push({ x, y, color });
      }
    }
    return svg(8, 8, cells);
  }

  window.pixels = { blockIcon, landscape, face };
})();
