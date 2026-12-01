package org.bukkit.entity;

public interface Player extends org.bukkit.command.CommandSender {
    java.util.UUID getUniqueId();
    void addResourcePack(java.util.UUID id, String url, byte[] hash, String prompt, boolean force);
    void removeResourcePack(java.util.UUID id);
}
