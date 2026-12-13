import { createHash } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const base = loadEnv(mode, process.cwd(), "VITE_").VITE_BASE || "/";
  if (!/^\/(?:[A-Za-z0-9_~.-]+\/)*$/.test(base) || base.split("/").some(part => part === "." || part === "..")) {
    throw new Error("VITE_BASE must be a path such as / or /ednovera-secretary/.");
  }

  const { version: phoneVersion } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  return {
    base,
    define: { "import.meta.env.PHONE_VERSION": JSON.stringify(phoneVersion) },
    server: { hmr: false },
    plugins: [{
      name: "offline-app-shell",
      apply: "build",
      // The worker and its WASM are emitted by the worker build. Hash the actual output, including both.
      writeBundle: {
        order: "post",
        handler({ dir }) {
          if (!dir) throw new Error("The offline phone build needs an output directory.");
          copyFileSync("THIRD_PARTY_NOTICES", join(dir, "THIRD_PARTY_NOTICES"));
          const files = readdirSync(dir, { recursive: true })
            .map(name => name.replaceAll("\\", "/"))
            .filter(name => name !== "sw.js" && statSync(join(dir, name)).isFile()).sort();
          if (!files.some(name => /\/qr\.worker-.*\.js$/.test(name)) || !files.some(name => name.endsWith(".wasm"))
            || !files.some(name => /\/sheet-preview\.worker-.*\.js$/.test(name))) {
            throw new Error("The offline phone build is missing a scanner worker or the QR reader’s WASM asset.");
          }
          const template = readFileSync("service-worker.js", "utf8");
          const hash = createHash("sha256").update(template).update(phoneVersion);
          for (const name of files) hash.update(name).update(readFileSync(join(dir, name)));
          writeFileSync(join(dir, "sw.js"), template.replace("__VERSION__", hash.digest("hex").slice(0, 16))
            .replace("__FILES__", JSON.stringify(files)));
        },
      },
    }],
  };
});
