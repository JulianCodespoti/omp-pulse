package org.json;

import java.util.LinkedHashMap;
import java.util.Map;

/** Host-test stand-in for the slice of android.org.json the notification inbox uses. */
public final class JSONObject {
    public static final Object NULL = new Object() { @Override public String toString() { return "null"; } };
    private final Map<String, Object> values = new LinkedHashMap<>();

    public JSONObject() {}

    public JSONObject(String text) throws JSONException {
        Object parsed = new Parser(text).parse();
        if (!(parsed instanceof JSONObject)) throw new JSONException("not an object");
        values.putAll(((JSONObject) parsed).values);
    }

    public JSONObject put(String key, Object value) throws JSONException {
        if (key == null) throw new JSONException("null key");
        if (value == null) values.remove(key); else values.put(key, value);
        return this;
    }
    public Object opt(String key) { return values.get(key); }
    public boolean has(String key) { return values.containsKey(key); }
    public boolean isNull(String key) { Object v = values.get(key); return v == null || v == NULL; }
    // Mirrors Android: a JSON null reads back as the string "null".
    public String optString(String key, String fallback) {
        Object v = values.get(key);
        return v == null ? fallback : String.valueOf(v);
    }
    public String optString(String key) { return optString(key, ""); }
    public boolean optBoolean(String key, boolean fallback) {
        Object v = values.get(key);
        return v instanceof Boolean ? (Boolean) v : fallback;
    }
    public long optLong(String key) { return optLong(key, 0L); }
    public long optLong(String key, long fallback) {
        Object v = values.get(key);
        return v instanceof Number ? ((Number) v).longValue() : fallback;
    }
    public JSONArray optJSONArray(String key) {
        Object v = values.get(key);
        return v instanceof JSONArray ? (JSONArray) v : null;
    }
    public JSONObject optJSONObject(String key) {
        Object v = values.get(key);
        return v instanceof JSONObject ? (JSONObject) v : null;
    }

    @Override public String toString() {
        StringBuilder out = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, Object> e : values.entrySet()) {
            if (!first) out.append(',');
            first = false;
            Parser.quote(out, e.getKey());
            out.append(':');
            Parser.write(out, e.getValue());
        }
        return out.append('}').toString();
    }

    static final class Parser {
        private final String s;
        private int i;
        Parser(String s) { this.s = s; }

        Object parse() throws JSONException {
            ws();
            Object v = value();
            ws();
            if (i != s.length()) throw new JSONException("trailing data");
            return v;
        }
        private void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
        private Object value() throws JSONException {
            if (i >= s.length()) throw new JSONException("unexpected end");
            char c = s.charAt(i);
            if (c == '{') return object();
            if (c == '[') return array();
            if (c == '"') return string();
            if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
            if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
            if (s.startsWith("null", i)) { i += 4; return NULL; }
            int start = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            if (start == i) throw new JSONException("unexpected character at " + i);
            String n = s.substring(start, i);
            try {
                return n.contains(".") || n.contains("e") || n.contains("E") ? (Object) Double.valueOf(n) : (Object) Long.valueOf(n);
            } catch (NumberFormatException e) { throw new JSONException("bad number"); }
        }
        private JSONObject object() throws JSONException {
            JSONObject out = new JSONObject();
            i++;
            ws();
            if (i < s.length() && s.charAt(i) == '}') { i++; return out; }
            while (true) {
                ws();
                if (i >= s.length() || s.charAt(i) != '"') throw new JSONException("key expected");
                String key = string();
                ws();
                if (i >= s.length() || s.charAt(i++) != ':') throw new JSONException("colon expected");
                ws();
                out.values.put(key, value());
                ws();
                if (i >= s.length()) throw new JSONException("unterminated object");
                char c = s.charAt(i++);
                if (c == '}') return out;
                if (c != ',') throw new JSONException("comma expected");
            }
        }
        private JSONArray array() throws JSONException {
            JSONArray out = new JSONArray();
            i++;
            ws();
            if (i < s.length() && s.charAt(i) == ']') { i++; return out; }
            while (true) {
                ws();
                out.add(value());
                ws();
                if (i >= s.length()) throw new JSONException("unterminated array");
                char c = s.charAt(i++);
                if (c == ']') return out;
                if (c != ',') throw new JSONException("comma expected");
            }
        }
        private String string() throws JSONException {
            StringBuilder out = new StringBuilder();
            i++;
            while (i < s.length()) {
                char c = s.charAt(i++);
                if (c == '"') return out.toString();
                if (c != '\\') { out.append(c); continue; }
                if (i >= s.length()) break;
                char e = s.charAt(i++);
                switch (e) {
                    case 'n': out.append('\n'); break;
                    case 't': out.append('\t'); break;
                    case 'r': out.append('\r'); break;
                    case 'b': out.append('\b'); break;
                    case 'f': out.append('\f'); break;
                    case 'u':
                        if (i + 4 > s.length()) throw new JSONException("bad escape");
                        try { out.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); }
                        catch (NumberFormatException x) { throw new JSONException("bad escape"); }
                        i += 4;
                        break;
                    default: out.append(e);
                }
            }
            throw new JSONException("unterminated string");
        }
        static void quote(StringBuilder out, String v) {
            out.append('"');
            for (int k = 0; k < v.length(); k++) {
                char c = v.charAt(k);
                if (c == '"' || c == '\\') out.append('\\').append(c);
                else if (c == '\n') out.append("\\n");
                else if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
                else out.append(c);
            }
            out.append('"');
        }
        static void write(StringBuilder out, Object v) {
            if (v instanceof String) quote(out, (String) v);
            else out.append(v);
        }
    }
}
