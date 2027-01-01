package xyz.zeox.astrallogger;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Astral Logger Android app: the same custom GUI as the Windows exe
 * (apps/gui/index.html, bundled in assets) in a WebView, bridged to the
 * exact same CLI engine. Node (Termux LTS build, shipped as libnode.so)
 * runs Env/run.js --termux, so the sample executes under the permission
 * model + network guard, labelled weaker than Linux bubblewrap by the
 * CLI itself. Outputs are saved under the app's files/Outputs and can be
 * exported to Downloads from the GUI.
 */
public class MainActivity extends Activity {
    private static final int PICK_FILE = 41;
    private WebView webView;
    private File appDir;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.addJavascriptInterface(new Bridge(), "AstralAndroid");
        setContentView(webView);
        Executors.newSingleThreadExecutor().execute(() -> {
            try {
                appDir = ensurePayloadExtracted();
                runOnUiThread(() -> webView.loadUrl("file:///android_asset/gui/index.html"));
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this,
                        "Failed to prepare Astral Logger: " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        });
    }

    /** Extracts assets/payload.zip once per app version. */
    private File ensurePayloadExtracted() throws Exception {
        String version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        File dest = new File(getFilesDir(), "app-" + version);
        File marker = new File(dest, ".extracted");
        if (marker.exists()) return dest;
        File tmp = new File(getFilesDir(), "app-" + version + ".tmp");
        deleteRecursively(tmp);
        tmp.mkdirs();
        try (ZipInputStream zip = new ZipInputStream(getAssets().open("payload.zip"))) {
            ZipEntry entry;
            byte[] buffer = new byte[64 * 1024];
            while ((entry = zip.getNextEntry()) != null) {
                File target = new File(tmp, entry.getName());
                if (!target.getCanonicalPath().startsWith(tmp.getCanonicalPath() + File.separator)) {
                    throw new SecurityException("payload path escapes destination: " + entry.getName());
                }
                target.getParentFile().mkdirs();
                try (OutputStream out = new FileOutputStream(target)) {
                    int n;
                    while ((n = zip.read(buffer)) > 0) out.write(buffer, 0, n);
                }
            }
        }
        new FileOutputStream(new File(tmp, ".extracted")).close();
        deleteRecursively(dest);
        if (!tmp.renameTo(dest)) throw new IllegalStateException("could not install payload");
        return dest;
    }

    private void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteRecursively(child);
        file.delete();
    }

    private String slugName(String raw, String fallback) {
        String base = raw == null ? "" : raw
                .replaceAll("(?i)\\.(lua|luau|txt)$", "")
                .replaceAll("[^A-Za-z0-9._-]+", "-")
                .replaceAll("^-+|-+$", "");
        if (base.length() > 60) base = base.substring(0, 60);
        return (base.isEmpty() ? fallback : base) + ".lua";
    }

    private JSONObject runLogger(JSONObject payload) {
        JSONObject result = new JSONObject();
        try {
            String mode = payload.optString("mode", "code");
            String name;
            List<String> args = new ArrayList<>();
            String node = new File(getApplicationInfo().nativeLibraryDir, "libnode.so").getAbsolutePath();
            args.add(node);
            args.add(new File(appDir, "Env/run.js").getAbsolutePath());
            args.add("--termux");
            File tmpInput = null;
            if ("link".equals(mode)) {
                String url = payload.optString("url", "");
                String last = Uri.parse(url).getLastPathSegment();
                name = slugName(last, "link");
                args.add("--link");
                args.add(url);
            } else if ("file".equals(mode)) {
                name = slugName(payload.optString("name", "script"), "script");
                tmpInput = new File(getCacheDir(), "input.lua");
                try (OutputStream out = new FileOutputStream(tmpInput)) {
                    out.write(payload.optString("content", "").getBytes(StandardCharsets.UTF_8));
                }
                args.add("--file");
                args.add(tmpInput.getAbsolutePath());
            } else {
                name = "output.lua";
                args.add("--code");
                args.add(payload.optString("code", ""));
            }
            JSONObject st = payload.optJSONObject("settings");
            if (st != null) {
                String executor = st.optString("executor", "");
                if (executor.matches("[A-Za-z0-9 _-]{1,30}")) { args.add("--executor"); args.add(executor); }
                int timeout = Math.min(120, Math.max(5, st.optInt("timeout", 45)));
                args.add("--timeout"); args.add(String.valueOf(timeout));
                if (st.optBoolean("explore")) args.add("--explore");
                if (st.optBoolean("exploreCallbacks")) args.add("--explore-callbacks");
            }
            File outDir = new File(getFilesDir(), "Outputs");
            outDir.mkdirs();
            File outFile = new File(outDir, name);
            args.add(outFile.getAbsolutePath());

            ProcessBuilder builder = new ProcessBuilder(args);
            builder.directory(getFilesDir());
            builder.environment().clear();
            builder.environment().put("HOME", getFilesDir().getAbsolutePath());
            builder.environment().put("TMPDIR", getCacheDir().getAbsolutePath());
            builder.environment().put("PATH", "/system/bin");
            builder.environment().put("LANG", "C.UTF-8");
            builder.environment().put("NO_COLOR", "1");
            builder.environment().put("LD_LIBRARY_PATH", getApplicationInfo().nativeLibraryDir);
            // Termux Node looks for CA roots under its prefix, absent
            // in the app sandbox: point it at the bundled Mozilla
            // roots so https link fetch can verify certificates.
            builder.environment().put("NODE_EXTRA_CA_CERTS",
                    new File(appDir, "Env/cacert.pem").getAbsolutePath());
            builder.redirectErrorStream(true);
            Process process = builder.start();
            String log;
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) sb.append(line).append('\n');
                log = sb.toString().trim();
            }
            int code = process.waitFor();
            if (tmpInput != null) tmpInput.delete();
            result.put("log", log);
            if (code != 0 || !outFile.exists()) {
                String[] lines = log.split("\n");
                result.put("ok", false);
                result.put("error", lines.length > 0 ? lines[lines.length - 1] : "logger exited with code " + code);
                return result;
            }
            result.put("ok", true);
            result.put("name", name);
            result.put("savedTo", "Outputs/" + name);
            result.put("source", new String(readAll(outFile), StandardCharsets.UTF_8));
            return result;
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("error", String.valueOf(e.getMessage()));
            } catch (Exception ignored) { }
            return result;
        }
    }

    private byte[] readAll(File file) throws Exception {
        try (InputStream in = new java.io.FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[64 * 1024];
            int n;
            while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
            return out.toByteArray();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILE || resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        Executors.newSingleThreadExecutor().execute(() -> {
            try (InputStream in = getContentResolver().openInputStream(uri);
                 ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[64 * 1024];
                int n;
                while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
                String name = uri.getLastPathSegment();
                if (name != null && name.contains("/")) name = name.substring(name.lastIndexOf('/') + 1);
                String js = "window.__astralFilePicked("
                        + JSONObject.quote(name == null ? "script.lua" : name) + ","
                        + JSONObject.quote(out.toString("UTF-8")) + ")";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this,
                        "Could not read file: " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        });
    }

    public class Bridge {
        @JavascriptInterface
        public void run(String json, int callbackId) {
            Executors.newSingleThreadExecutor().execute(() -> {
                JSONObject result;
                try {
                    result = runLogger(new JSONObject(json));
                } catch (Exception e) {
                    result = new JSONObject();
                    try {
                        result.put("ok", false);
                        result.put("error", String.valueOf(e.getMessage()));
                    } catch (Exception ignored) { }
                }
                String js = "window.__astralCallback(" + callbackId + ","
                        + JSONObject.quote(result.toString()) + ")";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            });
        }

        @JavascriptInterface
        public void pickFile() {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            runOnUiThread(() -> startActivityForResult(intent, PICK_FILE));
        }

        @JavascriptInterface
        public void copy(String text) {
            runOnUiThread(() -> {
                ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                clipboard.setPrimaryClip(ClipData.newPlainText("Astral Logger output", text));
            });
        }

        private void reply(int callbackId, JSONObject result) {
            String js = "window.__astralCallback(" + callbackId + ","
                    + JSONObject.quote(result.toString()) + ")";
            runOnUiThread(() -> webView.evaluateJavascript(js, null));
        }

        private File outputFile(String name) {
            String base = new File(name == null ? "" : name).getName();
            if (!base.matches("[A-Za-z0-9._-]+\\.(lua|luau|txt)") || base.startsWith(".")) return null;
            return new File(new File(getFilesDir(), "Outputs"), base);
        }

        @JavascriptInterface
        public void listOutputs(int callbackId) {
            Executors.newSingleThreadExecutor().execute(() -> {
                JSONObject result = new JSONObject();
                try {
                    JSONArray files = new JSONArray();
                    File[] list = new File(getFilesDir(), "Outputs").listFiles();
                    if (list != null) {
                        java.util.Arrays.sort(list, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
                        for (File f : list) {
                            if (outputFile(f.getName()) == null) continue;
                            JSONObject item = new JSONObject();
                            item.put("name", f.getName());
                            item.put("size", f.length());
                            item.put("modified", f.lastModified());
                            files.put(item);
                        }
                    }
                    result.put("ok", true);
                    result.put("files", files);
                } catch (Exception e) {
                    try { result.put("ok", false); result.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) { }
                }
                reply(callbackId, result);
            });
        }

        @JavascriptInterface
        public void readOutput(String name, int callbackId) {
            Executors.newSingleThreadExecutor().execute(() -> {
                JSONObject result = new JSONObject();
                try {
                    File file = outputFile(name);
                    if (file == null || !file.exists()) throw new Exception("not found");
                    result.put("ok", true);
                    result.put("name", file.getName());
                    result.put("source", new String(readAll(file), StandardCharsets.UTF_8));
                } catch (Exception e) {
                    try { result.put("ok", false); result.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) { }
                }
                reply(callbackId, result);
            });
        }

        @JavascriptInterface
        public void deleteOutput(String name, int callbackId) {
            Executors.newSingleThreadExecutor().execute(() -> {
                JSONObject result = new JSONObject();
                try {
                    File file = outputFile(name);
                    if (file != null) file.delete();
                    result.put("ok", true);
                } catch (Exception e) {
                    try { result.put("ok", false); result.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) { }
                }
                reply(callbackId, result);
            });
        }

        @JavascriptInterface
        public void save(String name, String content) {
            Executors.newSingleThreadExecutor().execute(() -> {
                try {
                    if (Build.VERSION.SDK_INT >= 29) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                        values.put(MediaStore.Downloads.MIME_TYPE, "text/plain");
                        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                        Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                            out.write(content.getBytes(StandardCharsets.UTF_8));
                        }
                    } else {
                        File downloads = Environment.getExternalStoragePublicDirectory(
                                Environment.DIRECTORY_DOWNLOADS);
                        try (OutputStream out = new FileOutputStream(new File(downloads, name))) {
                            out.write(content.getBytes(StandardCharsets.UTF_8));
                        }
                    }
                    runOnUiThread(() -> Toast.makeText(MainActivity.this,
                            "Saved to Downloads/" + name, Toast.LENGTH_SHORT).show());
                } catch (Exception e) {
                    runOnUiThread(() -> Toast.makeText(MainActivity.this,
                            "Save failed: " + e.getMessage(), Toast.LENGTH_LONG).show());
                }
            });
        }
    }
}
