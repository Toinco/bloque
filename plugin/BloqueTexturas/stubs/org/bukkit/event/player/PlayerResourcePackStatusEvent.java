package org.bukkit.event.player;

public class PlayerResourcePackStatusEvent extends PlayerEvent {
    public Status getStatus() { return null; }

    public enum Status { ACCEPTED, DECLINED }
}
