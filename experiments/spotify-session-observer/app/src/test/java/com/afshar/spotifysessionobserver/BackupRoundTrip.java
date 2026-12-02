package com.afshar.spotifysessionobserver;

import java.io.*;
import java.nio.file.*;
import java.util.*;

/** Test transport can lose connectivity both before and after an immutable create. */
public final class BackupRoundTrip {
    static class MemoryStorage implements CaptureBackup.Storage {
        final Map<String, byte[]> objects = new HashMap<>();
        boolean online;
        boolean loseReply;
        int creates;

        public void createIfAbsent(String key, File source) throws IOException {
            if (!online) throw new IOException("offline");
            if (!objects.containsKey(key)) {
                objects.put(key, Files.readAllBytes(source.toPath()));
                creates++;
            }
            if (loseReply) {
                loseReply = false;
                throw new IOException("reply lost");
            }
        }

        public InputStream download(String key) {
            return new ByteArrayInputStream(objects.get(key));
        }
    }

    public static void main(String[] args) throws Exception {
        File source = new File(args[0]);
        Path restored = Files.createDirectories(Paths.get(args[1]));
        File active = new File(source, "closed.ndjson");
        List<File> whileRecording = CaptureBackup.closedFiles(source, () -> active);
        if (whileRecording.contains(active) || !whileRecording.contains(new File(source, "interrupted.ndjson")))
            throw new AssertionError("Reconciliation must skip the open writer and recover abandoned captures");
        if (CaptureBackup.closedFiles(source, () -> null).size() != 2)
            throw new AssertionError("Expected both captures after closure");
        MemoryStorage storage = new MemoryStorage();
        for (String name : Arrays.asList("closed", "interrupted")) {
            File file = new File(source, name + ".ndjson");
            storage.online = false;
            expectRetry(file, storage);
            storage.online = true;
            storage.loseReply = true;
            expectRetry(file, storage);
            String hash = CaptureBackup.upload(file, "test-user", storage);
            String key = "test-user/" + name + "-" + hash + ".ndjson";
            try (InputStream downloaded = storage.download(key)) {
                Files.copy(downloaded, restored.resolve(file.getName()));
            }
            if (!Arrays.equals(Files.readAllBytes(file.toPath()), Files.readAllBytes(restored.resolve(file.getName()))))
                throw new AssertionError("Restored bytes differ");
            storage.objects.put(key, new byte[0]);
            expectRetry(file, storage);
        }
        if (storage.creates != 2) throw new AssertionError("Expected one create per capture");
    }

    private static void expectRetry(File file, MemoryStorage storage) throws Exception {
        try {
            CaptureBackup.upload(file, "test-user", storage);
            throw new AssertionError("Expected failed verification or network error");
        } catch (IOException expected) {
            // No receipt may be recorded.
        }
    }
}
