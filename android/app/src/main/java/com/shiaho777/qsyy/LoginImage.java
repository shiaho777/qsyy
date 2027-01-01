package com.shiaho777.qsyy;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import java.io.IOException;
import java.io.OutputStream;

final class LoginImage {
    private final ContentResolver resolver;
    private final Handler timer = new Handler(Looper.getMainLooper());
    private final Runnable expire = this::clear;
    private final SharedPreferences storage;
    private Uri image;

    LoginImage(Context context) {
        resolver = context.getContentResolver();
        storage = context.getSharedPreferences("login-image", Context.MODE_PRIVATE);
        String previous = storage.getString("pending", null);
        if (previous != null) {
            image = Uri.parse(previous);
            clear();
        }
    }

    synchronized boolean save(String png) {
        if (Build.VERSION.SDK_INT < 29 || png == null || png.length() > 512000) return false;
        clear();
        if (image != null) return false;
        try {
            byte[] bytes = Base64.decode(png, Base64.DEFAULT);
            if (bytes.length < 24 || bytes[0] != (byte) 137 || bytes[1] != 80 || bytes[2] != 78 || bytes[3] != 71) return false;
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, "qsyy-login-" + System.currentTimeMillis() + ".png");
            values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
            values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/qsyy");
            values.put(MediaStore.Images.Media.IS_PENDING, 1);
            image = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (image == null) return false;
            if (!storage.edit().putString("pending", image.toString()).commit()) throw new IOException();
            try (OutputStream out = resolver.openOutputStream(image)) {
                if (out == null) throw new IOException();
                out.write(bytes);
            }
            values.clear();
            values.put(MediaStore.Images.Media.IS_PENDING, 0);
            if (resolver.update(image, values, null, null) != 1) throw new IOException();
            timer.postDelayed(expire, 600000);
            return true;
        } catch (IOException | RuntimeException error) {
            clear();
            return false;
        }
    }

    synchronized void clear() {
        timer.removeCallbacks(expire);
        if (image == null) return;
        try {
            resolver.delete(image, null, null);
            storage.edit().remove("pending").apply();
            image = null;
        } catch (RuntimeException ignored) {}
    }
}
