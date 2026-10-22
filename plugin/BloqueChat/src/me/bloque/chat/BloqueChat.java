package me.bloque.chat;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerChatEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Filtro de palabras y silenciados para Bloque.
 *
 * La app escribe dos archivos en plugins/BloqueChat:
 *  - filtro.txt: primera línea "on" u "off"; después, una palabra o frase ya
 *    normalizada por línea.
 *  - silenciados.txt: "nombre<TAB>hasta (milisegundos)" por línea.
 *
 * El plugin los vuelve a leer cuando cambian. La normalización tiene que ser
 * igual a la de src/main/core/chatfilter.js.
 */
public final class BloqueChat extends JavaPlugin implements Listener {
    private static final Pattern TOKEN = Pattern.compile("[\\p{L}\\p{N}@$!|€+]+");
    private static final String[] SUFFIXES = {"s", "es", "as", "os", "ito", "ita", "itos", "itas", "azo", "aza", "ote", "ota", "ada", "ado", "ing", "ed", "er", "ers"};
    private static final Set<String> CHAT_COMMANDS = new HashSet<String>();

    static {
        for (String c : new String[] {"msg", "tell", "w", "whisper", "me", "say", "r", "reply", "teammsg", "tm", "m"}) CHAT_COMMANDS.add(c);
    }

    private volatile boolean filterOn = false;
    private volatile Set<String> words = new HashSet<String>();
    private volatile List<String[]> phrases = new ArrayList<String[]>();
    private volatile Map<String, Long> muted = new HashMap<String, Long>();
    private long filterStamp = -1;
    private long mutedStamp = -1;
    private volatile boolean running = true;

    @Override
    public void onEnable() {
        getDataFolder().mkdirs();
        reload();
        getServer().getPluginManager().registerEvents(this, this);
        // Un hilo propio (sirve también en Folia, que no tiene el planificador de siempre).
        Thread watcher = new Thread(new Runnable() {
            public void run() {
                while (running) {
                    try {
                        Thread.sleep(2000);
                        reload();
                    } catch (InterruptedException e) {
                        return;
                    } catch (Exception e) {
                        // Archivo a medio escribir: se reintenta en la próxima vuelta.
                    }
                }
            }
        }, "BloqueChat");
        watcher.setDaemon(true);
        watcher.start();
        getLogger().info("listo");
    }

    @Override
    public void onDisable() {
        running = false;
    }

    private void reload() {
        try {
            File filter = new File(getDataFolder(), "filtro.txt");
            long stamp = filter.exists() ? filter.lastModified() : 0;
            if (stamp != filterStamp) {
                filterStamp = stamp;
                Set<String> w = new HashSet<String>();
                List<String[]> p = new ArrayList<String[]>();
                boolean on = false;
                if (filter.exists()) {
                    List<String> lines = Files.readAllLines(filter.toPath(), StandardCharsets.UTF_8);
                    for (int i = 0; i < lines.size(); i++) {
                        String line = lines.get(i).trim();
                        if (i == 0) {
                            on = line.equalsIgnoreCase("on");
                            continue;
                        }
                        if (line.isEmpty()) continue;
                        if (line.contains(" ")) p.add(line.split(" "));
                        else w.add(line);
                    }
                }
                words = w;
                phrases = p;
                filterOn = on;
            }
            File mutes = new File(getDataFolder(), "silenciados.txt");
            stamp = mutes.exists() ? mutes.lastModified() : 0;
            if (stamp != mutedStamp) {
                mutedStamp = stamp;
                Map<String, Long> m = new HashMap<String, Long>();
                if (mutes.exists()) {
                    for (String line : Files.readAllLines(mutes.toPath(), StandardCharsets.UTF_8)) {
                        String[] parts = line.trim().split("\t");
                        if (parts.length < 2) continue;
                        try {
                            m.put(parts[0].toLowerCase(Locale.ROOT), Long.parseLong(parts[1]));
                        } catch (NumberFormatException e) {
                            // Línea rota: se saltea.
                        }
                    }
                }
                muted = m;
            }
        } catch (Exception e) {
            // Se reintenta en la próxima vuelta.
        }
    }

    static char leet(char c) {
        switch (c) {
            case '4': case '@': return 'a';
            case '3': case '€': return 'e';
            case '1': case '!': case '|': return 'i';
            case '0': return 'o';
            case '5': case '$': return 's';
            case '7': case '+': return 't';
            default: return c;
        }
    }

    static String normalize(String word) {
        String w = word.replaceAll("^[!|+]+|[!|+]+$", "").toLowerCase(Locale.ROOT);
        w = Normalizer.normalize(w, Normalizer.Form.NFD).replaceAll("[\\u0300-\\u036f]", "");
        StringBuilder out = new StringBuilder();
        for (char ch : w.toCharArray()) {
            char c = leet(ch);
            if (!((c >= 'a' && c <= 'z') || c == 'ñ')) continue;
            if (out.length() > 0 && out.charAt(out.length() - 1) == c) continue;
            out.append(c);
        }
        return out.toString();
    }

    private boolean matchesWord(String norm) {
        if (norm.isEmpty()) return false;
        if (words.contains(norm)) return true;
        for (String suffix : SUFFIXES) {
            if (norm.endsWith(suffix) && words.contains(normalize(norm.substring(0, norm.length() - suffix.length())))) return true;
        }
        return false;
    }

    /** Devuelve el texto con las palabras tapadas, o null si no hubo nada. */
    String censor(String text) {
        List<int[]> spans = new ArrayList<int[]>();
        List<String> norms = new ArrayList<String>();
        Matcher m = TOKEN.matcher(text);
        while (m.find()) {
            spans.add(new int[] {m.start(), m.end()});
            norms.add(normalize(m.group()));
        }
        boolean[] hit = new boolean[spans.size()];
        boolean any = false;
        for (int k = 0; k < norms.size(); k++) {
            if (matchesWord(norms.get(k))) {
                hit[k] = true;
                any = true;
            }
        }
        for (String[] phrase : phrases) {
            for (int k = 0; k + phrase.length <= norms.size(); k++) {
                boolean ok = true;
                for (int j = 0; j < phrase.length && ok; j++) ok = norms.get(k + j).equals(phrase[j]);
                if (ok) {
                    for (int j = 0; j < phrase.length; j++) hit[k + j] = true;
                    any = true;
                }
            }
        }
        if (!any) return null;
        StringBuilder out = new StringBuilder();
        int last = 0;
        for (int k = 0; k < spans.size(); k++) {
            if (!hit[k]) continue;
            int[] s = spans.get(k);
            out.append(text, last, s[0]);
            int len = text.codePointCount(s[0], s[1]);
            for (int i = 0; i < Math.max(3, len); i++) out.append('*');
            last = s[1];
        }
        out.append(text.substring(last));
        return out.toString();
    }

    private long mutedFor(Player player) {
        Long until = muted.get(player.getName().toLowerCase(Locale.ROOT));
        if (until == null) return 0;
        long left = until - System.currentTimeMillis();
        return left > 0 ? left : 0;
    }

    private void tellMuted(Player player, long left) {
        long minutes = Math.max(1, (left + 59999) / 60000);
        player.sendMessage("§cEstás silenciado. Vas a poder escribir de nuevo en " + minutes + " min.");
    }

    @EventHandler(priority = EventPriority.LOW, ignoreCancelled = true)
    public void onChat(AsyncPlayerChatEvent event) {
        Player player = event.getPlayer();
        long left = mutedFor(player);
        if (left > 0) {
            event.setCancelled(true);
            tellMuted(player, left);
            getLogger().info("silenciado " + player.getName() + ": " + event.getMessage());
            return;
        }
        if (!filterOn) return;
        String original = event.getMessage();
        String clean = censor(original);
        if (clean != null) {
            event.setMessage(clean);
            getLogger().info("filtrado " + player.getName() + ": " + original);
        }
    }

    @EventHandler(priority = EventPriority.LOW, ignoreCancelled = true)
    public void onCommand(PlayerCommandPreprocessEvent event) {
        String message = event.getMessage();
        String[] parts = message.substring(1).split(" ", 2);
        String command = parts[0].toLowerCase(Locale.ROOT);
        int colon = command.indexOf(':');
        if (colon >= 0) command = command.substring(colon + 1);
        if (!CHAT_COMMANDS.contains(command)) return;
        Player player = event.getPlayer();
        long left = mutedFor(player);
        if (left > 0) {
            event.setCancelled(true);
            tellMuted(player, left);
            return;
        }
        if (!filterOn || parts.length < 2) return;
        String clean = censor(parts[1]);
        if (clean != null) {
            event.setMessage("/" + parts[0] + " " + clean);
            getLogger().info("filtrado " + player.getName() + ": " + message);
        }
    }
}
