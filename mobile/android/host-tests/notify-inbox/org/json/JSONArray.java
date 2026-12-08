package org.json;

import java.util.ArrayList;
import java.util.List;

/** Host-test stand-in for the slice of android.org.json the notification inbox uses. */
public final class JSONArray {
    private final List<Object> values = new ArrayList<>();

    public JSONArray() {}

    public JSONArray(String text) throws JSONException {
        Object parsed = new JSONObject.Parser(text).parse();
        if (!(parsed instanceof JSONArray)) throw new JSONException("not an array");
        values.addAll(((JSONArray) parsed).values);
    }

    void add(Object value) { values.add(value); }
    public JSONArray put(Object value) { values.add(value); return this; }
    public int length() { return values.size(); }
    public Object opt(int index) { return index >= 0 && index < values.size() ? values.get(index) : null; }
    public String optString(int index, String fallback) {
        Object v = opt(index);
        return v == null ? fallback : String.valueOf(v);
    }
    public JSONObject optJSONObject(int index) {
        Object v = opt(index);
        return v instanceof JSONObject ? (JSONObject) v : null;
    }

    @Override public String toString() {
        StringBuilder out = new StringBuilder("[");
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) out.append(',');
            JSONObject.Parser.write(out, values.get(i));
        }
        return out.append(']').toString();
    }
}
