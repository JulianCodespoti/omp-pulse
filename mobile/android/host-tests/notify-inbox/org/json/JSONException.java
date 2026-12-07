package org.json;

/** Checked, like Android's: production code must handle malformed input. */
public class JSONException extends Exception {
    private static final long serialVersionUID = 1L;
    public JSONException(String message) { super(message); }
}
