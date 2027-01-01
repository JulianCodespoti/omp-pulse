package com.omppulse.app;

import java.net.URI;

/** The address WebView commits, not the spelling of a saved or baked URL. */
final class AppDocument {
    private final String origin;
    private final String encodedPath;

    AppDocument(String configuredUrl) {
        URI app = URI.create(configuredUrl);
        origin = app.getRawUserInfo() == null && app.getRawQuery() == null && app.getRawFragment() == null
                ? NotifyScope.originOf(app) : null;
        encodedPath = app.getRawPath();
    }

    boolean matches(String pageUrl) {
        if (origin == null || pageUrl == null) return false;
        // A route or query is not part of location.pathname. In particular,
        // WebView accepts fragment text that java.net.URI would reject.
        int end = pageUrl.indexOf('#');
        if (end < 0) end = pageUrl.length();
        int query = pageUrl.indexOf('?');
        if (query >= 0 && query < end) end = query;
        try {
            URI page = URI.create(pageUrl.substring(0, end));
            return page.getRawUserInfo() == null && encodedPath.equals(page.getRawPath())
                    && origin.equals(NotifyScope.originOf(page));
        } catch (IllegalArgumentException invalidUrl) {
            return false;
        }
    }
}
