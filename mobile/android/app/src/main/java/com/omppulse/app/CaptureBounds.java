package com.omppulse.app;

/** PixelCopy uses window coordinates, with right and bottom exclusive. */
final class CaptureBounds {
    final int left, top, right, bottom;

    private CaptureBounds(int left, int top, int right, int bottom) {
        this.left = left;
        this.top = top;
        this.right = right;
        this.bottom = bottom;
    }

    /** Round edges, not sizes, so adjacent CSS rectangles share the very same pixel boundary. */
    static CaptureBounds clip(double left, double top, double width, double height, double scale,
            int viewWidth, int viewHeight, int windowX, int windowY) {
        if (!Double.isFinite(left) || !Double.isFinite(top) || !Double.isFinite(width)
                || !Double.isFinite(height) || width <= 0 || height <= 0) return null;
        int x1 = edge(left * scale, viewWidth);
        int y1 = edge(top * scale, viewHeight);
        int x2 = edge((left + width) * scale, viewWidth);
        int y2 = edge((top + height) * scale, viewHeight);
        if (x2 <= x1 || y2 <= y1) return null;
        return new CaptureBounds(windowX + x1, windowY + y1, windowX + x2, windowY + y2);
    }

    private static int edge(double value, int limit) {
        return (int) Math.round(Math.max(0, Math.min(value, limit)));
    }
}
