package com.omppulse.app;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

final class PreviewFrameTest {
    private static void addresses() {
        AppDocument laptop = new AppDocument("https://Computer.example:443/app/");
        assert laptop.matches("https://computer.example/app/#s=%2Fchat") : "WebView omits :443";
        assert laptop.matches("https://computer.example:443/app/?source=home#s=a|b");
        assert new AppDocument("http://localhost:80/app/").matches("http://localhost/app/");
        assert new AppDocument("https://localhost/").matches("https://localhost:443/#settings");
        assert !laptop.matches("https://computer.example:8443/app/");
        assert !laptop.matches("http://computer.example:443/app/");
        assert !laptop.matches("https://other.example/app/");
        assert !laptop.matches("https://user@computer.example/app/");
        assert !laptop.matches("https://computer.example/app/file");
        assert !laptop.matches("https://computer.example/%61pp/");
        assert !laptop.matches("https://computer.example/app%2F");
        assert !laptop.matches("https://computer.example/p/file#/app/");
        assert !laptop.matches("about:blank");
    }

    private static void documents() {
        DocumentGate laptop = new DocumentGate();
        DocumentGate other = new DocumentGate();
        String key = laptop.bootstrapKey();
        assert other.open(key) == null : "keys cannot cross WebViews";
        assert !laptop.owns(null);
        String a = laptop.open(key);
        assert !laptop.owns(key) && !other.owns(a) : "only the new document owns its calls";
        assert laptop.open(null) == null && laptop.open("") == null;
        assert laptop.owns(a) : "a refused request interrupted the app";
        String b = laptop.open(key);
        assert !laptop.owns(a) : "a document survived its replacement";
        laptop.leave(a);
        assert laptop.owns(b) : "late pagehide closed the new app";
        laptop.leave(b);
        assert !laptop.owns(b);
        String c = laptop.open(key);
        laptop.close();
        assert !laptop.owns(c) && laptop.open(key) == null;
    }

    private static void geometry() {
        // A 440 dpi phone with an offset window. Rounding width separately loses a pixel.
        CaptureBounds a = CaptureBounds.clip(1, 2, 2, 3, 2.75, 1080, 2000, 5, 66);
        CaptureBounds b = CaptureBounds.clip(3, 2, 4, 3, 2.75, 1080, 2000, 5, 66);
        assert a.left == 8 && a.top == 72 && a.right == 13 && a.bottom == 80;
        assert a.right == b.left && b.right == 24;
        CaptureBounds full = CaptureBounds.clip(-10, -12, 600, 1200, 3, 1080, 2000, 5, 66);
        assert full.left == 5 && full.top == 66 && full.right == 1085 && full.bottom == 2066;
        assert CaptureBounds.clip(0, 800, 20, 50, 2.75, 1080, 2000, 5, 66) == null;
        assert CaptureBounds.clip(0, 0, 0.01, 50, 2.75, 1080, 2000, 5, 66) == null;
        assert CaptureBounds.clip(Double.NaN, 0, 10, 50, 2.75, 1080, 2000, 5, 66) == null;
        assert CaptureBounds.clip(10, 0, Double.POSITIVE_INFINITY, 50, 2.75, 1080, 2000, 5, 66) == null;
    }

    private static void pictures() {
        ArrayDeque<Runnable> worker = new ArrayDeque<>();
        List<String> recycled = new ArrayList<>();
        PendingCapture<String> images = new PendingCapture<>(worker::add, pixels -> "png:" + pixels, recycled::add);
        String first = images.offer("app", "before");
        String second = images.offer("app", "after");
        assert recycled.equals(List.of("before")) : "superseded pixels held until encoding";
        assert images.take("app", first) == null;
        assert images.take("other", second) == null;
        assert "".equals(images.take("app", second)) && "".equals(images.take("app", second)) : "a slow encoder lost the picture";
        worker.forEach(Runnable::run);
        worker.clear();
        assert "png:after".equals(images.take("app", second));
        assert images.take("app", second) == null : "a picture can only be claimed once";
        assert recycled.equals(List.of("before", "after")) : "bitmap was leaked or recycled twice";
        String old = images.offer("app", "old");
        images.clear();
        worker.remove().run();
        assert images.take("app", old) == null && recycled.equals(List.of("before", "after", "old"));
        PendingCapture<String> broken = new PendingCapture<>(Runnable::run, pixels -> { throw new IllegalStateException(); }, recycled::add);
        assert broken.take("app", broken.offer("app", "torn")) == null && recycled.contains("torn") : "a failed picture is waited for";
    }

    public static void main(String[] args) {
        addresses();
        documents();
        geometry();
        pictures();
        System.out.println("OK: app addresses, document rotation, window clipping and single-use screen captures");
    }
}
