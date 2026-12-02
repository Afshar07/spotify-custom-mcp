package com.afshar.spotifysessionobserver;

import java.io.*;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/** Uploads closed capture bytes without parsing or rewriting interrupted records. */
public final class CaptureBackup {
    interface Storage {
        void createIfAbsent(String key, File source) throws IOException;
        InputStream download(String key) throws IOException;
    }

    static java.util.List<File> closedFiles(File directory, java.util.function.Supplier<File> active) {
        File[] entries = directory.listFiles();
        java.util.List<File> captures = new java.util.ArrayList<>();
        if (entries == null) return captures;
        for (File file : entries) {
            if (file.isFile() && file.getName().endsWith(".ndjson") && !file.equals(active.get())) {
                captures.add(file);
            }
        }
        return captures;
    }

    static String sha256(InputStream input) throws IOException {
        try (InputStream stream = input) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[32768];
            int count;
            while ((count = stream.read(buffer)) != -1) digest.update(buffer, 0, count);
            StringBuilder hex = new StringBuilder(64);
            for (byte value : digest.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", value));
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    static String upload(File file, String user, Storage storage) throws IOException {
        String hash = sha256(new FileInputStream(file));
        String name = file.getName();
        String key = user + "/" + name.substring(0, name.length() - ".ndjson".length()) + "-" + hash + ".ndjson";
        storage.createIfAbsent(key, file);
        if (!hash.equals(sha256(storage.download(key)))) throw new IOException("Backup checksum mismatch");
        return hash;
    }
}
