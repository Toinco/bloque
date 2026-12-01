# Bloque

App de escritorio para crear y hostear servers de Minecraft (Java Edition) y jugar con amigos, sin tocar el router.

## Qué hace

- Crea servers **Vanilla**, **Paper**, **Fabric**, **Forge** o **NeoForge** de cualquier versión publicada (Vanilla desde la 1.2.5, Forge desde la 1.7.10), incluidas las snapshots.
- Descarga sola la versión de Java que necesita cada versión de Minecraft.
- Prende y apaga el server, muestra la consola, deja mandar comandos y lista quién está jugando.
- Conecta un túnel de [playit.gg](https://playit.gg) para que los amigos entren con una dirección, sin abrir puertos y sin mostrar la IP de quien hostea.
- Comprueba sola que la dirección pública responda cuando el server está prendido.
- **Servers compartidos**: el server vive en una carpeta de Google Drive, Dropbox, OneDrive o iCloud compartida entre amigos. Cualquiera lo prende desde su compu: la app trae la última versión, avisa a los demás que lo tiene prendido, y al apagarlo sube el mundo. Si se comparte también el túnel, la dirección es siempre la misma.
- Pestaña **Jugadores**: lista blanca y admins con botones, vida de los jugadores (corazones en el Tab y debajo del nombre) y skins en modo no premium (SkinsRestorer).
- Pestaña **Plugins / Mods**: busca e instala gratis desde Modrinth lo que sea compatible con la versión del server, con sus dependencias.
- Pestaña **Backups**: un backup del mundo cada vez que se apaga el server (guarda los últimos 10), backups a mano y restauración (antes de restaurar guarda el mundo actual).

### Novedades de la 0.3

- **Mundo**: dificultad, modo de juego, PvP, jugadores máximos, semilla, distancia de visión y reglas (mantener inventario, ciclo de día…) con botones. Varios mundos por server, importar un mundo de un jugador (de tu Minecraft, una carpeta o un .zip), exportarlo para jugarlo solo, pregenerar con Chunky, mapa 3D con BlueMap y cambio de versión de Minecraft con backup y aviso de mods incompatibles.
- **Automático**: se vuelve a prender si se cae (hasta 3 veces seguidas), reinicio cada X horas con aviso en el chat, apagado si no hay nadie.
- **Rendimiento**: TPS, memoria y procesador en vivo con gráfico, detector de lag que explica la causa y botón para optimizar según la compu.
- **Amigos**: chat del server dentro de la app, avisos en la compu cuando alguien entra o un amigo prende el compartido, invitación con código, roles (admin, constructor, jugador, visitante), estadísticas y ranking, jugadores de Bedrock con Geyser + Floodgate, "Preparar mi Minecraft" (perfil en el launcher con la misma versión, cargador y mods) y avisos a Discord.
- **Mods**: plantillas, modpacks de Modrinth (y CurseForge con clave gratis de su API), datapacks, packs de texturas del server (varios a la vez en Paper; cada jugador elige con /texturas) y "Actualizar todo".
- **Compartidos**: se sube y se baja solo lo que cambió (formato 2), con historial de las últimas 15 versiones para volver atrás. Los compartidos viejos (formato 1) se leen igual y pasan solos al formato nuevo la primera vez que se suben. Ojo: después de eso, los amigos necesitan Bloque 0.3 o más nueva.
- **La app**: ícono propio, instalador de verdad para Windows, menú en la barra de Mac / bandeja de Windows, sonidos, temas Overworld / Nether / End, consola con autocompletar (Tab), historial (↑), filtros y búsqueda, atajos de teclado (⌘/), asistente de primer uso, historial de actividad, botón Diagnosticar, pantalla de espacio en disco y actualizaciones automáticas entre amigos.

### Novedades de la 0.4

- **Server y rendimiento**: perfilador spark que dice qué mod o plugin causa el lag; prueba automática de versiones de Java (y del recolector ZGC) que se queda con la más rápida midiendo los milisegundos por tick; tipos **Purpur** y **Folia**; precarga del mundo al prender; pasarle el server prendido a otra compu del grupo; **redes con Velocity** (lobby, survival, creativo con una sola dirección); "prender al entrar" (el server duerme y se despierta cuando alguien intenta entrar) y Wake-on-LAN; **backups incrementales** (con las piezas de la sincronización: entran cientos ocupando poco), copia a la nube (Drive, Dropbox, OneDrive, iCloud) y **modo prueba** (copia del server para probar y "Aplicar al real").
- **Mundo**: editor visual del mapa (dibujado por Bloque, sin plugins) con spawn, borde y zonas protegidas; reiniciar el Nether o el End; línea de tiempo con una captura del mapa en cada backup; vista previa de semillas; mundos de **Bedrock** (.mcworld) con Chunker; achicar el mundo borrando chunks sin visitar.
- **Amigos**: pestaña **Grupo** con votación ("3 de 5 quieren jugar a las 21"), agenda con recordatorios, modo fiesta (carrera, escondidas, PvP por equipos), fotos del grupo, compus del grupo, bienvenida y reglas, y moderación (avisar, silenciar, echar, banear un rato, con historial); perfil de cada amigo con skin, horas, logros y quién lo invitó; **logros propios del grupo** que aparecen en el juego; **bot de Discord de dos vías** (chat y /prender, /apagar, /estado, /votar); avisos al celular con ntfy.
- **Chat**: botón de **filtro de palabras**. Apagado, el chat es libre; prendido, tapa insultos en la app, en Discord y (en Paper, Purpur y Folia, con el plugin BloqueChat que viene con la app) adentro del juego. En los demás tipos, avisa o echa al que escribe una palabra prohibida.
- **Mods**: perfiles de mods (activar y desactivar sin borrar), revisión de conflictos y dependencias antes de prender, mods de los amigos sincronizados solos, Sodium, Iris y shaders desde "Preparar mi Minecraft", aviso de versión nueva de Minecraft con cuántos mods ya son compatibles.
- **La app**: panel web para el celular, Tailscale como alternativa a playit, salud de los últimos 30 días, "¿Qué significa esto?" en los errores de la consola, exportar e importar toda la configuración, accesibilidad (tamaño de letra, alto contraste, menos animaciones, teclado), recorrido guiado de cada pestaña, pruebas automáticas y canal beta de actualizaciones.

Ojo: en Minecraft 26 los mundos guardan las estadísticas en `players/stats`; desde esta versión Bloque las lee bien.

### Novedades de la 0.5

- **Sin cortes**: la compu no se duerme sola con el server prendido; si igual se duerme (tapa cerrada), guarda el mundo antes y al volver reconecta todo. El túnel se reconecta solo y se vigila cada minuto. Un solo Bloque por compu, cierre de servers huérfanos, motivo de cada caída en palabras simples y registro en `bloque.log`.
- **Windows**: baja el agente correcto de playit (`playitd`, firmado y verificado por hash). Antes bajaba el programa de consola y el túnel nunca conectaba.
- **Conexión** (botón Cambiar, al lado de la dirección): playit, directo por UPnP, Tailscale o dirección propia; nombre gratis con DuckDNS; puerto; pedir otra dirección a playit.
- **Voz y mapas**: túnel UDP propio para Simple Voice Chat, y "Preparar mi Minecraft" instala los mods que acompañan a los plugins.
- **Shaders**: el Sodium exacto que pide Iris, OpenGL, avisos de lo que no se pudo instalar, otros launchers y extras recomendados al grupo.
- **Compartir sin Drive**: directo entre las compus con Syncthing (la app lo baja y lo verifica sola), con un código. Los de carpeta en la nube siguen andando y se pasan con "Pasar a directo".
- **Fotos al instante** (cifradas, por ntfy.sh), subir fotos a mano, hacer privadas las tuyas con el candado (salen de la carpeta compartida y quedan solo en tu compu), ordenarlas en grupos (por ejemplo "Ubicaciones copadas"), y a Discord si hay webhook.
- **Mundo**: barra de ubicación, Nether cerrado y End cerrado. Diagnosticar avisa si hay un build nuevo de Paper.

### Solo para invitados y actualizaciones desde GitHub

- **El código** está en el repo privado `Toinco/bloque`. Solo lo ve Thiago.
- **Las versiones** (apps armadas) y la lista de invitados están en otro repo privado, `Toinco/bloque-releases`, sin código. La app lo lee con la GitHub App "Bloque-Toinco", instalada solo en ese repo y solo para leer. Su llave (`src/main/github-app.pem`) no se sube a git: está solo en la compu de Thiago y va adentro de la app al armarla. Si se pierde, se genera otra en github.com/settings/apps/bloque-toinco → Credentials.
- **Invitados**: cada uno pone su código una sola vez al abrir Bloque. Sin código válido, la app no abre. Sin internet sigue abriendo hasta 14 días desde la última comprobación.

```bash
npm run invitar -- "Nombre"   # crea un código y lo muestra
npm run quitar -- "Nombre"    # le quita el acceso (su Bloque se bloquea)
npm run admin -- "Nombre"     # lo hace admin
npm run miembro -- "Nombre"   # le saca el admin
npm run invitados             # lista quién tiene acceso y sus códigos
```

**Admins y miembros**: los admins cambian todo. Los miembros (todos los demás) prenden el server, ven todo (fotos incluidas), hablan por el chat, votan y ponen marcas en el mapa, pero no cambian nada. Solo el dueño (el primer admin de la lista) elige admins. Qué puede hacer un miembro está en `src/main/core/roles.js`; lo que no está ahí, no lo puede hacer. Para ver la app como un amigo: `BLOQUE_ROLE=miembro npm start`.

Lo mismo está en la app: **Ajustes de Bloque → Invitados** (solo aparece en la compu que tiene sesión de GitHub con permiso, o sea la de Thiago). Los códigos se guardan solo en esta compu, en `invitaciones.json` dentro de los datos de Bloque. En GitHub queda solo su huella.

**Publicar una versión nueva**: subí `version` en `package.json` y corré

```bash
npm run release -- "Qué cambió"
```

Arma Mac y Windows, sube el código a `Toinco/bloque` y publica la versión en `Toinco/bloque-releases`. Las apps de los invitados la ven en unos minutos y muestran el botón **Actualizar**. Las versiones con guion (`0.5.0-beta.1`) solo las ven los que eligieron el canal beta.

En modo desarrollo (`npm start`) no se pide código; para probar la pantalla: `BLOQUE_GATE=1 npm start`.

### Actualizaciones entre amigos (carpeta compartida)

Cada Bloque con "Pasarle mi versión de Bloque a mis amigos" activado deja una copia de sí mismo en `bloque-app/` dentro de cada carpeta compartida, y los demás la encuentran ahí y se actualizan. Para publicar a mano las versiones recién armadas (Mac y Windows a la vez):

```bash
npm run publish-update -- "/ruta/a/la/carpeta/compartida"
```

## Usarla

- **Mac con Apple Silicon (M1 en adelante):** `dist/Bloque-0.4.0-arm64.dmg`
- **Mac con Intel:** `dist/Bloque-0.4.0.dmg`
- **Windows (64 bits):** `dist/Bloque-0.4.0-instalador.exe` (o el `.zip` si no querés instalar)

La app no está firmada con un certificado pago (ver [FIRMAR.md](FIRMAR.md) para las opciones), así que el sistema muestra una advertencia la primera vez:

- Mac: Ajustes del Sistema → Privacidad y seguridad → "Abrir igualmente".
- Windows: "Más información" → "Ejecutar de todas formas".

## Desarrollo

```bash
npm install
npm start
```

```bash
npm test
```

```bash
npm run test:core
```

```bash
npm run test:ui
```

`test:core` prueba las piezas del núcleo sin internet (mundos, filtro, backups, red, panel web). `test:ui` abre la app con dos servers de mentira y recorre todas las pestañas y ventanas (con `-- --captura` guarda una imagen).

El plugin del chat (`plugin/BloqueChat`) ya viene compilado en `bin/plugins/BloqueChat.jar`. Para volver a compilarlo hace falta un JDK:

```bash
JAVA_HOME=/ruta/al/jdk npm run build-plugin
```

Para publicar una versión beta (solo la ven los amigos que eligieron el canal beta), poné una versión con guion en `package.json`, por ejemplo `0.5.0-beta.1`, y publicala igual que siempre.

`npm test` crea un server de cada tipo en una carpeta temporal y verifica que arranque hasta el pedido de EULA. Se le puede pasar tipo y versión: `node scripts/smoke-test.js vanilla 1.8.9`.

Para generar los instaladores: `npm run dist:mac` y `npm run dist:win`. El ícono se dibuja con `npm run icons`.

Para probar sin tocar tus servers de verdad: `BLOQUE_DATA_DIR=/tmp/bloque-prueba npm start`.

Si `npm start` dice que Electron no se instaló bien, borrar `node_modules/electron/dist` y descomprimir a mano el zip de `~/Library/Caches/electron` en esa carpeta (pasa con versiones muy nuevas de Node).

## Dónde se guarda todo

Los servers, los mundos y las versiones de Java quedan en la carpeta de datos de la app:

- Mac: `~/Library/Application Support/Bloque`
- Windows: `%APPDATA%\Bloque`

Cada server es una carpeta normal de Minecraft: se puede copiar a otro hosting sin cambios.

## El túnel en Mac

playit no publica un binario oficial para Mac. `bin/darwin-arm64/playitd` y `bin/darwin-x64/playitd` están compilados
desde el código oficial (<https://github.com/playit-cloud/playit-agent>, versión 1.0.12) con
`cargo build --release --package playitd` (para Intel, con `--target x86_64-apple-darwin`).

La tipografía de los títulos es Pixelify Sans (licencia SIL OFL, en `src/renderer/fonts`).
En Windows la app descarga el binario oficial firmado la primera vez que se usa el túnel.
