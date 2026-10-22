# Firmar Bloque

Mac y Windows muestran una advertencia al abrir apps que no están firmadas con
un certificado de desarrollador. Firmar no lo puede hacer la app sola: hace
falta una cuenta y, casi siempre, pagar. Estas son las opciones, de la más
barata a la más cara.

## Windows

- **SignPath Foundation (gratis)**: firma gratis proyectos de código abierto.
  Requisitos: el código tiene que estar público (por ejemplo en GitHub, con
  licencia libre) y las versiones se arman en un servicio de integración
  continua (GitHub Actions). Se pide en https://signpath.org.
- **Azure Trusted Signing (unos 10 dólares por mes)**: Microsoft verifica tu
  identidad y firma desde la nube. electron-builder lo soporta con
  `win.azureSignOptions`.
- **Certificado propio (desde unos 70 dólares por año)**: por ejemplo Certum
  "Open Source Code Signing". Con el archivo .pfx:

```bash
CSC_LINK=/ruta/al/certificado.pfx CSC_KEY_PASSWORD=la-clave npm run dist:win
```

  (y sacar `"signExecutable": false` de `package.json`).

Aun firmada, Windows SmartScreen puede avisar las primeras semanas, hasta que
la app junta "reputación" con las descargas.

## Mac

- **Apple Developer Program (99 dólares por año)**: es la única forma de que
  Mac no muestre el aviso (firma + "notarización"). Con la cuenta y el
  certificado "Developer ID Application" instalado en el Llavero:

```bash
npm run dist:mac -- -c.mac.identity="Developer ID Application: Tu Nombre (EQUIPO)" -c.mac.hardenedRuntime=true -c.mac.notarize=true
```

  con las variables `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` y `APPLE_TEAM_ID`.

Sin eso, la app queda firmada "ad hoc" (como ahora): anda igual, pero la
primera vez hay que abrirla desde Ajustes del Sistema → Privacidad y seguridad →
"Abrir igualmente". Las actualizaciones entre amigos ya le sacan la marca de
cuarentena, así que el aviso aparece una sola vez.
