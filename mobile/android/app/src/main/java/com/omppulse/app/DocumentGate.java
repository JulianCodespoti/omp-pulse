package com.omppulse.app;

import java.util.UUID;

/**
 * One gate per WebView. Only the document-start script knows the bootstrap
 * key. Every call carries its document's own proof, never an "authorise next"
 * flag: every frame in a WebView shares the same JavaBridge thread.
 */
final class DocumentGate {
    private final String bootstrapKey = UUID.randomUUID().toString();
    private volatile String current;
    private boolean closed;

    String bootstrapKey() { return bootstrapKey; }

    synchronized String open(String key) {
        if (closed || !bootstrapKey.equals(key)) return null;
        current = UUID.randomUUID().toString();
        return current;
    }

    boolean owns(String document) { return document != null && document.equals(current); }

    synchronized void leave(String document) {
        if (owns(document)) current = null;
    }

    synchronized void close() {
        closed = true;
        current = null;
    }
}
