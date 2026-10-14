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

## Usarla

- **Mac con Apple Silicon (M1 en adelante):** `dist/Bloque-0.2.0-arm64.dmg`
- **Mac con Intel:** `dist/Bloque-0.2.0.dmg`
- **Windows (64 bits):** descomprimir `dist/Bloque-0.2.0-win.zip` y abrir `Bloque.exe`

La app no está firmada con un certificado pago, así que el sistema muestra una advertencia la primera vez:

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

`npm test` crea un server de cada tipo en una carpeta temporal y verifica que arranque hasta el pedido de EULA. Se le puede pasar tipo y versión: `node scripts/smoke-test.js vanilla 1.8.9`.

Para generar los instaladores: `npm run dist:mac` y `npm run dist:win`.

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
