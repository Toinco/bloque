<div align="center">

<img src="build/icon.png" width="104" alt="Bloque icon">

# Bloque

**Create a Minecraft server and play with friends, without touching your router.**

A desktop app for macOS and Windows.

[Download](https://github.com/Toinco/bloque/releases/latest) | [Léelo en español](README.es.md)

<img src="docs/home.png" alt="A server in Bloque, ready to be started">

</div>

## What it does

- **Any server, one button.** Vanilla, Paper, Purpur, Folia, Fabric, Forge and NeoForge. Bloque downloads the server and the Java version it needs.
- **Friends join from anywhere.** It opens a [playit.gg](https://playit.gg) tunnel, so there are no ports to forward and the host's IP stays hidden. UPnP and Tailscale also work.
- **Anyone in the group can host.** The world is synced between computers, directly through Syncthing or through a cloud folder. Only the changed parts travel, and the last 15 versions are kept.
- **Mods and plugins** from Modrinth, with their dependencies and a compatibility check.
- **It explains problems.** Crash causes in plain words, a lag detector, and automatic Java tuning based on measured tick times.
- **Safe worlds.** Incremental backups, restore, and a test copy of the server to try changes on.

<img src="docs/mods.png" alt="Installing mods from Modrinth inside Bloque">

## How it is built

| Part | Where |
| --- | --- |
| Electron main process, IPC and permissions | [`src/main`](src/main) |
| Server, sync, tunnel, backup and diagnosis modules | [`src/main/core`](src/main/core) |
| Interface in plain JavaScript, with no framework | [`src/renderer`](src/renderer) |
| Java plugins that run inside the server | [`plugin`](plugin) |
| Core and interface tests | [`scripts`](scripts) |

Electron and electron-builder are the only npm dependencies. Formats such as NBT, Minecraft regions, PNG and ZIP are read and written by the app's own code.

## Run it

```bash
npm install
npm start
```

```bash
npm run test:core   # logic
npm run test:ui     # opens the app with sample data and walks through it
```

The app is not signed with a paid certificate, so macOS and Windows show a warning the first time. On a Mac, go to System Settings, Privacy & Security, and choose Open Anyway. On Windows, choose More info, then Run anyway.
