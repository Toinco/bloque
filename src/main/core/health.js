// Muestra la vida de cada jugador en la lista del Tab (como corazones) y debajo
// de su nombre, usando el marcador (scoreboard) del propio juego. No necesita
// plugins, así que funciona en Vanilla, Paper y Fabric.

const OBJECTIVE = 'bloque_vida';

// El marcador existe desde la 1.5 y los corazones en el Tab desde la 1.13,
// cuando además cambiaron los nombres de los comandos.
const SCOREBOARD_SINCE = Date.parse('2013-03-13T00:00:00Z');
const MODERN_SINCE = Date.parse('2018-07-18T00:00:00Z');

function released(meta) {
  return meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity;
}

function healthSupported(meta) {
  return released(meta) >= SCOREBOARD_SINCE;
}

function healthCommands(meta, on) {
  if (!healthSupported(meta)) return [];
  if (!on) return [`scoreboard objectives remove ${OBJECTIVE}`];
  if (released(meta) >= MODERN_SINCE) {
    return [
      `scoreboard objectives add ${OBJECTIVE} health {"text":"❤","color":"red"}`,
      `scoreboard objectives modify ${OBJECTIVE} rendertype hearts`,
      `scoreboard objectives setdisplay list ${OBJECTIVE}`,
      `scoreboard objectives setdisplay below_name ${OBJECTIVE}`,
    ];
  }
  return [
    `scoreboard objectives add ${OBJECTIVE} health ❤`,
    `scoreboard objectives setdisplay list ${OBJECTIVE}`,
    `scoreboard objectives setdisplay belowName ${OBJECTIVE}`,
  ];
}

module.exports = { healthCommands, healthSupported };
