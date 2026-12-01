package org.bukkit.command;

public interface CommandSender {
    void sendMessage(String message);
    Spigot spigot();

    class Spigot {
        public void sendMessage(net.md_5.bungee.api.chat.BaseComponent component) {}
    }
}
