package com.omppulse.app;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;

/**
 * Which computer, under which pairing, a notification connection speaks for.
 *
 * INVARIANT: a scope is the identity of everything the native inbox keeps or does for one
 * computer: its stream cursor, the notifications it delivered, the acknowledgements owed to it
 * and the actions a notification may take. It is captured once, when a connection (or a
 * notification) is created, and carried with that work. Nothing re-reads "the current computer"
 * midway, so a switch cannot send one computer's credential to another or file one computer's
 * cursor under another. The same computer paired again (a different token) is a different scope.
 *
 * The token is the request credential only: it takes no part in identity and is never persisted
 * by the inbox, which keeps just {@link #key()}.
 */
final class NotifyScope {
    private final String origin;
    private final String pairing;
    private final String token;

    private NotifyScope(String origin, String pairing, String token) {
        this.origin = origin;
        this.pairing = pairing;
        this.token = token;
    }

    /** The scope of {@code token} against the daemon serving {@code appUrl}, or null for either missing or unusable. */
    static NotifyScope of(String appUrl, String token) {
        if (appUrl == null || token == null || token.isEmpty()) return null;
        try {
            String origin = originOf(URI.create(appUrl));
            return origin == null ? null : new NotifyScope(origin, fingerprint(token), token);
        } catch (Exception e) {
            return null;
        }
    }

    /** scheme://host[:port], lower case, default port dropped; null unless http(s). */
    static String originOf(URI url) {
        String scheme = url.getScheme() == null ? "" : url.getScheme().toLowerCase(Locale.ROOT);
        int defaultPort;
        if ("https".equals(scheme)) defaultPort = 443;
        else if ("http".equals(scheme)) defaultPort = 80;
        else return null;
        String host = url.getHost();
        if (host == null || host.isEmpty()) return null;
        StringBuilder origin = new StringBuilder(scheme).append("://").append(host.toLowerCase(Locale.ROOT));
        int port = url.getPort();
        if (port != -1 && port != defaultPort) origin.append(':').append(port);
        return origin.toString();
    }

    private static String fingerprint(String token) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(("omp-pulse-notify-scope\0" + token).getBytes(StandardCharsets.UTF_8));
        StringBuilder hex = new StringBuilder();
        for (int i = 0; i < 8; i++) hex.append(String.format(Locale.ROOT, "%02x", hash[i] & 0xff));
        return hex.toString();
    }

    String origin() { return origin; }

    /** Base of every API request for this scope. */
    String apiBase() { return origin; }

    String token() { return token; }

    /** Stable, token-free identity: safe to persist and to carry in an intent. */
    String key() { return origin + "#" + pairing; }

    /** The origin a {@link #key()} belongs to, or null when it is not a key. */
    static String originOfKey(String key) {
        int hash = key == null ? -1 : key.lastIndexOf('#');
        return hash <= 0 ? null : key.substring(0, hash);
    }

    /**
     * Whether work captured under {@code key} may act on {@code current}. A missing key is work
     * that predates scopes (an old notification still in the shade) and acts on the current computer
     * as it always did.
     */
    static boolean permits(String key, NotifyScope current) {
        if (key == null || key.isEmpty()) return current != null;
        return current != null && key.equals(current.key());
    }

    @Override public boolean equals(Object other) {
        return other instanceof NotifyScope && key().equals(((NotifyScope) other).key());
    }

    @Override public int hashCode() { return key().hashCode(); }

    // The token must never reach a log through string concatenation.
    @Override public String toString() { return "NotifyScope[" + key() + "]"; }
}
