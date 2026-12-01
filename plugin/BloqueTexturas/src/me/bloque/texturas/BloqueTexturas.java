package me.bloque.texturas;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import net.md_5.bungee.api.chat.ClickEvent;
import net.md_5.bungee.api.chat.TextComponent;

import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerResourcePackStatusEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Varios packs de texturas a la vez (server.properties solo acepta uno).
 *
 * La app escribe plugins/BloqueTexturas/packs.txt: la primera línea es
 * "obligatorio" u "opcional"; después, "id TAB sha1 TAB dirección TAB nombre".
 * El plugin guarda en apagados.txt los que apagó cada jugador con /texturas:
 * "jugador TAB id id id".
 */
public final class BloqueTexturas extends JavaPlugin implements Listener {
    private static final class Pack {
        UUID id;
        byte[] sha1;
        String url;
        String title;
    }

    private List<Pack> packs = new ArrayList<Pack>();
    private boolean required = false;
    private long stamp = -1;
    private long size = -1;
    // Los jugadores que ya entraron alguna vez figuran acá, aunque no hayan apagado nada.
    private final Map<UUID, Set<UUID>> off = new HashMap<UUID, Set<UUID>>();
    // Los que tienen las texturas del server desactivadas en su propio juego.
    private final Set<UUID> declined = Collections.synchronizedSet(new HashSet<UUID>());

    @Override
    public void onEnable() {
        getDataFolder().mkdirs();
        loadOff();
        reload();
        getServer().getPluginManager().registerEvents(this, this);
        getLogger().info("listo: " + packs.size() + " packs");
    }

    private synchronized void reload() {
        File file = new File(getDataFolder(), "packs.txt");
        long now = file.exists() ? file.lastModified() : 0;
        if (now == stamp && file.length() == size) return;
        List<Pack> list = new ArrayList<Pack>();
        boolean must = false;
        try {
            if (file.exists()) {
                List<String> lines = Files.readAllLines(file.toPath(), StandardCharsets.UTF_8);
                for (int i = 0; i < lines.size(); i++) {
                    if (i == 0) {
                        must = lines.get(i).trim().equals("obligatorio");
                        continue;
                    }
                    String[] parts = lines.get(i).split("\t");
                    if (parts.length < 4) continue;
                    Pack pack = new Pack();
                    pack.id = UUID.fromString(parts[0]);
                    pack.sha1 = hex(parts[1]);
                    pack.url = parts[2];
                    pack.title = parts[3];
                    list.add(pack);
                }
            }
        } catch (Exception e) {
            getLogger().warning("no pude leer packs.txt: " + e);
            return; // Se reintenta la próxima vez.
        }
        packs = list;
        required = must;
        stamp = now;
        size = file.length();
    }

    private static byte[] hex(String text) {
        if (text.length() != 40) return null;
        byte[] out = new byte[20];
        for (int i = 0; i < 20; i++) out[i] = (byte) Integer.parseInt(text.substring(i * 2, i * 2 + 2), 16);
        return out;
    }

    private synchronized List<Pack> current() {
        reload();
        return packs;
    }

    private synchronized boolean isOff(UUID player, UUID pack) {
        Set<UUID> set = off.get(player);
        return set != null && set.contains(pack);
    }

    /** Anota que el jugador entró. Devuelve true la primera vez. */
    private synchronized boolean firstTime(UUID player) {
        if (off.containsKey(player)) return false;
        off.put(player, new HashSet<UUID>());
        saveOff();
        return true;
    }

    private synchronized boolean setOff(UUID player, UUID pack, boolean value) {
        Set<UUID> set = off.get(player);
        if (set == null) {
            set = new HashSet<UUID>();
            off.put(player, set);
        }
        boolean changed = value ? set.add(pack) : set.remove(pack);
        if (changed) saveOff();
        return changed;
    }

    private synchronized void loadOff() {
        File file = new File(getDataFolder(), "apagados.txt");
        if (!file.exists()) return;
        try {
            for (String line : Files.readAllLines(file.toPath(), StandardCharsets.UTF_8)) {
                String[] parts = line.split("\t");
                try {
                    Set<UUID> set = new HashSet<UUID>();
                    if (parts.length > 1) for (String id : parts[1].trim().split(" ")) if (!id.isEmpty()) set.add(UUID.fromString(id));
                    off.put(UUID.fromString(parts[0].trim()), set);
                } catch (IllegalArgumentException e) {
                    // Línea rota: se saltea.
                }
            }
        } catch (Exception e) {
            getLogger().warning("no pude leer apagados.txt: " + e);
        }
    }

    private void saveOff() {
        List<String> lines = new ArrayList<String>();
        for (Map.Entry<UUID, Set<UUID>> entry : off.entrySet()) {
            StringBuilder line = new StringBuilder(entry.getKey().toString()).append('\t');
            for (UUID id : entry.getValue()) line.append(id).append(' ');
            lines.add(line.toString());
        }
        try {
            Files.write(new File(getDataFolder(), "apagados.txt").toPath(), lines, StandardCharsets.UTF_8);
        } catch (Exception e) {
            getLogger().warning("no pude guardar apagados.txt: " + e);
        }
    }

    private void send(Player player, Pack pack) {
        player.addResourcePack(pack.id, pack.url, pack.sha1, null, required);
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent event) {
        Player player = event.getPlayer();
        declined.remove(player.getUniqueId());
        List<Pack> list = current();
        if (list.isEmpty()) return;
        for (Pack pack : list) if (required || !isOff(player.getUniqueId(), pack.id)) send(player, pack);
        if (!required && firstTime(player.getUniqueId())) {
            button(player, "§7Este server tiene texturas. Para elegir cuáles usar, escribí §b/texturas", "/texturas");
        }
    }

    @EventHandler
    public void onStatus(PlayerResourcePackStatusEvent event) {
        UUID id = event.getPlayer().getUniqueId();
        if (event.getStatus() == PlayerResourcePackStatusEvent.Status.DECLINED) declined.add(id);
        else if (event.getStatus() == PlayerResourcePackStatusEvent.Status.ACCEPTED) declined.remove(id);
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player)) {
            sender.sendMessage("Este comando es para usar adentro del juego.");
            return true;
        }
        Player player = (Player) sender;
        List<Pack> list = current();
        if (list.isEmpty()) {
            player.sendMessage("§7Este server no tiene texturas.");
            return true;
        }
        if (required) {
            player.sendMessage("§7En este server las texturas son obligatorias: no se pueden desactivar.");
            return true;
        }
        if (args.length > 0) {
            String arg = args[0].toLowerCase(Locale.ROOT);
            if (arg.equals("si") || arg.equals("no")) {
                for (Pack pack : list) change(player, pack, arg.equals("si"));
            } else {
                int n;
                try {
                    n = Integer.parseInt(arg);
                } catch (NumberFormatException e) {
                    n = 0;
                }
                if (n < 1 || n > list.size()) {
                    player.sendMessage("§cEse número no está en la lista.");
                } else {
                    Pack pack = list.get(n - 1);
                    change(player, pack, isOff(player.getUniqueId(), pack.id));
                }
            }
        }
        show(player, list);
        return true;
    }

    private void change(Player player, Pack pack, boolean on) {
        if (!setOff(player.getUniqueId(), pack.id, !on)) return;
        if (on) send(player, pack);
        else player.removeResourcePack(pack.id);
    }

    private void show(Player player, List<Pack> list) {
        player.sendMessage("§6§lTexturas del server §7(tocá una para prenderla o apagarla)");
        for (int i = 0; i < list.size(); i++) {
            Pack pack = list.get(i);
            boolean isOff = isOff(player.getUniqueId(), pack.id);
            button(player, (isOff ? "§c✘ §7" : "§a✔ §f") + (i + 1) + ". " + pack.title + (isOff ? " §8(apagada)" : ""), "/texturas " + (i + 1));
        }
        button(player, "§a[Prender todas]", "/texturas si");
        button(player, "§c[Apagar todas]", "/texturas no");
        if (declined.contains(player.getUniqueId())) {
            player.sendMessage("§eTu juego las está rechazando: salí, elegí el server en la lista → Editar → Paquetes de recursos del server: Preguntar.");
        }
    }

    private void button(Player player, String text, String command) {
        try {
            TextComponent part = new TextComponent(text);
            part.setClickEvent(new ClickEvent(ClickEvent.Action.RUN_COMMAND, command));
            ((CommandSender) player).spigot().sendMessage(part);
        } catch (Throwable e) {
            // Sin mensajes con botón: queda el texto con el comando.
            player.sendMessage(text.contains(command) ? text : text + " §8" + command);
        }
    }

    @Override
    public List<String> onTabComplete(CommandSender sender, Command command, String label, String[] args) {
        List<String> out = new ArrayList<String>();
        if (args.length != 1) return out;
        int count = current().size();
        for (int i = 1; i <= count; i++) out.add(String.valueOf(i));
        out.add("si");
        out.add("no");
        return out;
    }
}
