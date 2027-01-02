package com.omppulse.app;

import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.function.Function;

/** One unclaimed picture per WebView. Only the JavaBridge thread changes the slot. */
final class PendingCapture<T> {
    private final Executor worker;
    private final Function<T, String> encode;
    private final Consumer<T> recycle;
    private String owner;
    private String id;
    private CompletableFuture<String> result;

    PendingCapture(Executor worker, Function<T, String> encode, Consumer<T> recycle) {
        this.worker = worker;
        this.encode = encode;
        this.recycle = recycle;
    }

    String offer(String document, T pixels) {
        clear();
        owner = document;
        id = UUID.randomUUID().toString();
        // A serial encoder may still own an older picture. Replacing a queued
        // picture frees its pixels immediately, not when the worker catches up.
        AtomicReference<T> waiting = new AtomicReference<>(pixels);
        result = CompletableFuture.supplyAsync(() -> {
            T image = waiting.getAndSet(null);
            if (image == null) return null;
            try {
                return encode.apply(image);
            } finally {
                recycle.accept(image);
            }
        }, worker);
        result.whenComplete((url, error) -> {
            T unused = waiting.getAndSet(null);
            if (unused != null) recycle.accept(unused);
        });
        return id;
    }

    /** Empty while the picture is being made, null when there is none to come. It is handed over once. */
    String take(String document, String key) {
        if (result == null || !owner.equals(document) || !id.equals(key)) return null;
        if (!result.isDone()) return "";
        CompletableFuture<String> made = result;
        result = null;
        return made.isCompletedExceptionally() ? null : made.join();
    }

    void clear() {
        if (result != null) result.complete(null);
        result = null;
    }
}
