package org.bukkit.plugin.java;

import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;

public abstract class JavaPlugin implements org.bukkit.plugin.Plugin {
    public final java.io.File getDataFolder() { return null; }
    public java.util.logging.Logger getLogger() { return null; }
    public final org.bukkit.Server getServer() { return null; }
    public void onEnable() {}
    public void onDisable() {}
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) { return false; }
    public java.util.List<String> onTabComplete(CommandSender sender, Command command, String label, String[] args) { return null; }
}
