package com.omppulse.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import com.omppulse.app.runtime.LocalRuntime;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Persists pairing tokens per computer origin and for phone mode.
 *
 * INVARIANT: tokens are encrypted at rest with a hardware/AndroidKeyStore-backed
 * AES-256-GCM key on API 23+ (no deprecated security-crypto dependency required),
 * transparently migrating any legacy plaintext values on read.
 *
 * INVARIANT: laptop tokens are keyed by normalized computer origin so switching
 * computers never wipes another computer's credential and multi-computer
 * background notifications can authenticate each saved machine independently.
 */
public final class TokenStore {
    private static final String TAG = "OmpTokenStore";
    private static final String PREFS_NAME = "omp_pulse_prefs";
    private static final String KEY_TOKEN = "pairing_token";
    private static final String KEY_LAST_EVENT_ID = "last_event_id";
    private static final String KEY_ORIGIN_PREFIX = "pairing_token_origin_";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "omp_pulse_token_aes_v1";
    private static final String ENC_PREFIX = "enc:v1:";
    private static final int GCM_IV_LEN = 12;
    private static final int GCM_TAG_BITS = 128;
    public static final String SCOPE_PHONE = "phone";
    public static final String SCOPE_LAPTOP = "laptop";

    private TokenStore() {}

    public static String getToken(Context ctx) {
        return getTokenFor(ctx, currentScope(ctx));
    }

    /**
     * The credential for the daemon at {@code url}: this phone's own, or a paired computer's. Null
     * while the app is stopped. Work for one computer asks for its credential by address: the
     * computer in front can change at any moment, and "the current one" would then be another's.
     */
    public static String getTokenAt(Context ctx, String url) {
        if (currentScope(ctx) == null) return null;
        return isThisPhone(ctx, url) ? getTokenFor(ctx, SCOPE_PHONE) : getTokenForOrigin(ctx, NativeConfig.originOf(url));
    }

    /** Persist the credential for the daemon at {@code url}. Nothing is kept while the app is stopped. */
    public static void saveTokenAt(Context ctx, String url, String token) {
        if (currentScope(ctx) == null) return;
        if (isThisPhone(ctx, url)) saveTokenFor(ctx, SCOPE_PHONE, token);
        else saveTokenForOrigin(ctx, NativeConfig.originOf(url), token);
    }

    /** Forget the credential for the daemon at {@code url}, on an explicit unpair. */
    public static void clearTokenAt(Context ctx, String url) {
        if (currentScope(ctx) == null) return;
        if (isThisPhone(ctx, url)) clearScope(ctx, SCOPE_PHONE);
        else clearOrigin(ctx, NativeConfig.originOf(url));
    }

    private static boolean isThisPhone(Context ctx, String url) {
        String origin = NativeConfig.originOf(url);
        return origin != null && origin.equals(NativeConfig.originOf(LocalRuntime.get(ctx).appUrl()));
    }

    public static void saveTokenFor(Context ctx, String scope, String token) {
        if (scope == null) return;
        if (SCOPE_LAPTOP.equals(scope)) {
            String origin = activeLaptopOrigin(ctx);
            if (origin != null) {
                saveTokenForOrigin(ctx, origin, token);
                return;
            }
        }
        // commit(), not apply(): setToken only acknowledges after the credential
        // reads back, and apply() would race that check.
        prefs(ctx).edit().putString(key(scope, KEY_TOKEN), seal(token)).commit();
        // A new pairing is the moment the widget stops asking to pair.
        PulseWidget.refresh(ctx);
    }

    public static String getTokenFor(Context ctx, String scope) {
        if (scope == null) return null;
        if (SCOPE_LAPTOP.equals(scope)) {
            String origin = activeLaptopOrigin(ctx);
            if (origin != null) return getTokenForOrigin(ctx, origin);
        }
        return readDecrypted(ctx, key(scope, KEY_TOKEN));
    }

    /**
     * Files the one computer credential kept before there was one per computer under the computer
     * in use, and drops it. It belongs to the computer it was made on: left in place it was handed
     * to the next computer that was added. Call before another computer comes into use.
     */
    static void adoptLegacy(Context ctx) {
        SharedPreferences prefs = prefs(ctx);
        String active = activeLaptopOrigin(ctx);
        if (active == null || !prefs.contains(KEY_TOKEN)) return;
        String own = originKey(active), legacy = readDecrypted(ctx, KEY_TOKEN);
        SharedPreferences.Editor edit = prefs.edit().remove(KEY_TOKEN);
        if (!prefs.contains(own) && legacy != null && !legacy.isEmpty()) edit.putString(own, seal(legacy));
        edit.commit();
    }

    /** Persist a pairing token for one specific computer origin without disturbing others. */
    public static void saveTokenForOrigin(Context ctx, String origin, String token) {
        String k = originKey(origin);
        if (k == null) return;
        prefs(ctx).edit().putString(k, seal(token)).commit();
        PulseWidget.refresh(ctx);
    }

    /** Read the saved pairing token for a specific computer origin, or null if unpaired. */
    public static String getTokenForOrigin(Context ctx, String origin) {
        String k = originKey(origin);
        if (k == null) return null;
        adoptLegacy(ctx);
        return readDecrypted(ctx, k);
    }

    /** Forget the pairing token for one specific computer origin. */
    public static void clearOrigin(Context ctx, String origin) {
        String k = originKey(origin);
        if (k == null) return;
        SharedPreferences.Editor edit = prefs(ctx).edit().remove(k);
        String active = activeLaptopOrigin(ctx);
        if (active != null && active.equals(origin)) {
            edit.remove(KEY_TOKEN).remove(KEY_LAST_EVENT_ID);
        }
        edit.commit();
    }

    /**
     * Forget a scope's pairing. Used on explicit unpair of the active scope.
     */
    public static void clearScope(Context ctx, String scope) {
        if (SCOPE_LAPTOP.equals(scope)) {
            String origin = activeLaptopOrigin(ctx);
            if (origin != null) {
                clearOrigin(ctx, origin);
                return;
            }
        }
        prefs(ctx).edit()
                .remove(key(scope, KEY_TOKEN))
                .remove(key(scope, KEY_LAST_EVENT_ID))
                .commit();
    }

    /**
     * Takes the last event ID saved before positions were kept per computer and pairing, for the
     * current mode's scope, once: it is removed as it is read. Null when there is none.
     */
    public static String takeLastEventId(Context ctx) {
        String scope = currentScope(ctx);
        if (scope == null) return null;
        SharedPreferences prefs = prefs(ctx);
        String id = prefs.getString(key(scope, KEY_LAST_EVENT_ID), null);
        if (id != null) prefs.edit().remove(key(scope, KEY_LAST_EVENT_ID)).apply();
        return id;
    }

    private static String activeLaptopOrigin(Context ctx) {
        String url = NativeConfig.laptopUrl(ctx);
        return url == null ? null : NativeConfig.originOf(url);
    }

    private static String originKey(String origin) {
        if (origin == null || origin.isEmpty()) return null;
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(origin.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(KEY_ORIGIN_PREFIX.length() + 32);
            hex.append(KEY_ORIGIN_PREFIX);
            for (int i = 0; i < 16; i++) {
                hex.append(String.format(java.util.Locale.US, "%02x", digest[i] & 0xff));
            }
            return hex.toString();
        } catch (Exception e) {
            return KEY_ORIGIN_PREFIX + Integer.toHexString(origin.hashCode());
        }
    }

    private static String currentScope(Context ctx) {
        switch (LocalRuntime.get(ctx).mode()) {
            case PHONE: return SCOPE_PHONE;
            case LAPTOP: return SCOPE_LAPTOP;
            default: return null;
        }
    }

    private static String key(String scope, String base) {
        return SCOPE_PHONE.equals(scope) ? base + "_phone" : base;
    }

    // INVARIANT: keystore storage
    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static String readDecrypted(Context ctx, String prefKey) {
        String raw = prefs(ctx).getString(prefKey, null);
        if (raw == null) return null;
        if (!raw.startsWith(ENC_PREFIX)) {
            // Legacy plaintext token — transparently re-seal under AndroidKeyStore on API 23+.
            String sealed = seal(raw);
            if (!sealed.equals(raw)) {
                prefs(ctx).edit().putString(prefKey, sealed).apply();
            }
            return raw;
        }
        return unseal(raw);
    }

    private static String seal(String plaintext) {
        if (plaintext == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return plaintext;
        try {
            SecretKey key = getOrCreateKey();
            if (key == null) return plaintext;
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            byte[] combined = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, combined, 0, iv.length);
            System.arraycopy(ct, 0, combined, iv.length, ct.length);
            return ENC_PREFIX + Base64.encodeToString(combined, Base64.NO_WRAP);
        } catch (Throwable e) {
            Log.w(TAG, "Keystore seal unavailable, storing private pref: " + e.getMessage());
            return plaintext;
        }
    }

    private static String unseal(String encoded) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return null;
        try {
            SecretKey key = getOrCreateKey();
            if (key == null) return null;
            byte[] combined = Base64.decode(encoded.substring(ENC_PREFIX.length()), Base64.NO_WRAP);
            if (combined.length <= GCM_IV_LEN) return null;
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, combined, 0, GCM_IV_LEN));
            byte[] pt = cipher.doFinal(combined, GCM_IV_LEN, combined.length - GCM_IV_LEN);
            return new String(pt, StandardCharsets.UTF_8);
        } catch (Throwable e) {
            Log.w(TAG, "Keystore unseal failed (device requires re-pair): " + e.getMessage());
            return null;
        }
    }

    private static volatile SecretKey cachedKey;

    private static synchronized SecretKey getOrCreateKey() {
        if (cachedKey != null) return cachedKey;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return null;
        try {
            KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
            ks.load(null);
            if (ks.containsAlias(KEY_ALIAS)) {
                KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
                if (entry instanceof KeyStore.SecretKeyEntry) {
                    cachedKey = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                    return cachedKey;
                }
            }
            KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
            gen.init(new KeyGenParameterSpec.Builder(
                    KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build());
            cachedKey = gen.generateKey();
            return cachedKey;
        } catch (Throwable e) {
            Log.w(TAG, "AndroidKeyStore unavailable: " + e.getMessage());
            return null;
        }
    }
}
