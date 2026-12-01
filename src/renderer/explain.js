// "¿Qué significa esto?": explicaciones en palabras simples de los errores más
// comunes que aparecen en la consola, con un botón para arreglarlo cuando se puede.
// action: 'ram' (subir la memoria), 'diagnose', 'mods' (revisar mods), 'version'.

const EXPLANATIONS = [
  {
    re: /OutOfMemoryError|Java heap space|GC overhead limit/i,
    title: 'Se quedó sin memoria',
    text: 'El server usó toda la memoria RAM que le diste y no pudo seguir. Pasa con muchos mods, muchos jugadores o mundos grandes. Subile la memoria en Ajustes (si la compu tiene de sobra) y reinicialo.',
    action: ['ram', 'Ir a la memoria'],
  },
  {
    re: /UnsupportedClassVersionError|class file version (\d+)|compiled by a more recent version of the Java Runtime/i,
    title: 'Un archivo pide una versión más nueva de Java',
    text: 'Algún mod o plugin está hecho para una versión de Java más nueva que la que usa este server. Casi siempre es porque ese mod es para otra versión de Minecraft. Revisá los mods (o tocá "Diagnosticar").',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /FAILED TO BIND TO PORT|Address already in use|BindException/i,
    title: 'El puerto está ocupado',
    text: 'Otro programa está usando el puerto del server: puede ser otro server de Minecraft, el Minecraft abierto con "Abrir en LAN", o un server que quedó colgado. Cerralo (o reiniciá la compu) y volvé a prender.',
    action: ['diagnose', 'Diagnosticar'],
  },
  {
    re: /You need to agree to the EULA/i,
    title: 'Falta aceptar el EULA',
    text: 'Mojang pide aceptar su licencia antes de prender un server. Bloque te la pregunta al tocar "Prender".',
  },
  {
    re: /Missing or unsupported mandatory dependencies|requires .* (but|which is) (missing|not installed)|Mod .* requires|depends on/i,
    title: 'A un mod le falta otro',
    text: 'Un mod necesita otro mod para funcionar (una "dependencia") y no está instalado, o está en una versión que no le sirve. Tocá "Revisar mods" para ver cuál falta y buscarlo.',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /Incompatible mods? found|incompatible with|Duplicate mods? found|duplicate mod/i,
    title: 'Mods que no se llevan',
    text: 'Hay dos mods que no pueden estar juntos, o el mismo mod está dos veces (dos versiones). Dejá uno solo.',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /Mixin.*(apply|transformation) failed|MixinApplyError|InvalidInjectionException|MixinTransformerError/i,
    title: 'Un mod chocó con el juego o con otro mod',
    text: 'Un mod intentó cambiar una parte del juego y no pudo, casi siempre porque es para otra versión de Minecraft o choca con otro mod. El nombre del mod suele aparecer en las líneas de arriba.',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /environment.*client|Attempted to load class .*client|net\/minecraft\/client|ClassNotFoundException: net\.minecraft\.client/i,
    title: 'Un mod del lado del jugador en el server',
    text: 'Hay un mod que es solo para el juego (gráficos, menús, minimapa) y en el server no anda. Sacalo de los mods del server: va en el Minecraft de cada uno.',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /NoClassDefFoundError|ClassNotFoundException|NoSuchMethodError|NoSuchFieldError/i,
    title: 'Falta una pieza de código',
    text: 'Algún mod o plugin busca algo que no está: suele ser porque es para otra versión de Minecraft, o porque le falta otro mod/plugin del que depende.',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /ZipException|zip END header not found|invalid LOC header|error in opening zip file|Invalid or corrupt jarfile/i,
    title: 'Un archivo está roto',
    text: 'Un .jar (un mod, un plugin o el propio server) está dañado, seguramente porque la descarga se cortó. Sacalo y volvé a instalarlo. Si es el server, cambiá la versión (en Mundo) para que se vuelva a bajar.',
    action: ['mods', 'Revisar mods'],
  },
  {
    re: /Can't keep up!|Running \d+ms or \d+ ticks behind/i,
    title: 'El server se atrasó',
    text: 'El server no llegó a hacer todo a tiempo. Si pasa de vez en cuando (al prender, o cuando alguien explora lejos) es normal. Si pasa seguido, tocá "Buscar qué causa el lag" en Rendimiento.',
    action: ['perf', 'Ver rendimiento'],
  },
  {
    re: /Exception (in|while) ticking|Ticking (entity|block entity)|Exception in server tick loop/i,
    title: 'Algo del mundo hizo fallar al server',
    text: 'Un bicho, un bloque con función (cofre, horno, máquina de un mod) o una granja provocó un error mientras el server lo procesaba. Si se repite, el informe de error (en Diagnosticar) dice dónde está; muchas veces se arregla restaurando un backup reciente.',
    action: ['diagnose', 'Diagnosticar'],
  },
  {
    re: /Failed to load datapacks?|Failed to load function|Couldn't load .* datapack|Errors in currently selected datapacks/i,
    title: 'Un datapack tiene errores',
    text: 'Algún datapack está hecho para otra versión de Minecraft o tiene un error. El server arranca igual sin ese datapack. Si no lo usás, sacalo en la pestaña Mods → Datapacks.',
  },
  {
    re: /level\.dat.*(corrupt|failed)|Failed to load level|Exception reading .*level\.dat|Corrupt(ed)? (chunk|region)/i,
    title: 'El mundo tiene un archivo dañado',
    text: 'Una parte del mundo no se pudo leer (puede pasar si la compu se apagó de golpe). Restaurá el último backup en Historial; Bloque guarda el mundo actual antes, así no perdés nada.',
    action: ['backups', 'Ir a los backups'],
  },
  {
    re: /Watchdog|server has stopped responding|A single server tick took/i,
    title: 'El server se colgó',
    text: 'El server se quedó trabado más de un minuto y se cerró solo para no quedar colgado para siempre. Suele ser una granja enorme, un mod con un problema o la compu muy cargada.',
    action: ['perf', 'Ver rendimiento'],
  },
  {
    re: /UnknownHostException|Connection (refused|timed out|reset)|SocketTimeoutException|No route to host/i,
    title: 'No se pudo conectar a internet',
    text: 'El server (o un mod) quiso conectarse a internet y no pudo. Revisá el WiFi. Si el resto anda, puede ser un servicio que está caído un rato.',
  },
  {
    re: /Outdated (client|server)|Incompatible client|multiplayer\.disconnect\.(outdated|incompatible)/i,
    title: 'Alguien entró con otra versión',
    text: 'Un jugador quiso entrar con una versión de Minecraft distinta a la del server. Tiene que elegir la misma versión en el launcher (o usar "Preparar mi Minecraft").',
  },
  {
    re: /lost connection: (Disconnected|Timed out)|Internal Exception: java\.io\.IOException/i,
    title: 'Un jugador se desconectó',
    text: 'Se cortó la conexión de un jugador (su internet, o cerró el juego). No es un problema del server.',
  },
  {
    re: /Failed to verify username|invalid session|Not authenticated with/i,
    title: 'No se pudo verificar la cuenta',
    text: 'Mojang no confirmó la cuenta de ese jugador. Puede ser que use una cuenta no premium (activá "Dejar entrar cuentas no premium" en Ajustes) o que los servidores de Mojang estén con problemas.',
  },
  {
    re: /was kicked for floating|moved too quickly|moved wrongly/i,
    title: 'El server echó a alguien por moverse raro',
    text: 'El server pensó que un jugador estaba volando o moviéndose demasiado rápido. Pasa con lag o con mods de movimiento. Si molesta, en Mundo activá "Permitir volar".',
  },
  {
    re: /Error occurred while enabling|Could not load 'plugins|Plugin .* (failed|generated an exception)|Error loading plugin/i,
    title: 'Un plugin no arrancó',
    text: 'Un plugin falló al prender: suele ser porque es para otra versión del server o le falta otro plugin. El nombre aparece en la misma línea. Revisalo en la pestaña Plugins.',
    action: ['mods', 'Revisar plugins'],
  },
  {
    re: /\bException\b|\bERROR\b|\bSEVERE\b|\bFATAL\b/i,
    title: 'Un error',
    text: 'El server avisó de un error. Si el server sigue andando bien, se puede ignorar. Si se cae o algo no funciona, tocá "Diagnosticar" o mirá las líneas de arriba: el nombre de un mod o plugin suele dar la pista.',
    action: ['diagnose', 'Diagnosticar'],
  },
];

function explainLine(text) {
  return EXPLANATIONS.find((e) => e.re.test(text)) || null;
}

function openExplain(line) {
  const found = explainLine(line);
  if (!found) return;
  $('explain-title').textContent = found.title;
  $('explain-line').textContent = line.length > 400 ? `${line.slice(0, 400)}…` : line;
  $('explain-text').textContent = found.text;
  const action = $('explain-action');
  action.hidden = !found.action || (!isAdmin() && ['ram', 'mods'].includes(found.action[0]));
  if (found.action) {
    action.textContent = found.action[1];
    action.onclick = () => {
      closeModal('modal-explain');
      const kind = found.action[0];
      if (kind === 'diagnose') runDiagnose();
      if (kind === 'ram') {
        showTab('settings');
        $('set-ram').focus();
      }
      if (kind === 'mods') {
        showTab('mods');
        runModCheck();
      }
      if (kind === 'perf') showTab('perf');
      if (kind === 'backups') showTab('backups');
    };
  }
  openModal('modal-explain');
}
