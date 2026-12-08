import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "orca-plugin");

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#4F46E5" />
      <stop offset="100%" stop-color="#7C3AED" />
    </linearGradient>
  </defs>
  <rect x="8" y="8" width="240" height="240" rx="56" fill="url(#bg)" />
  <rect x="44" y="54" width="112" height="84" rx="14" fill="#FFFFFF" fill-opacity="0.95" />
  <rect x="58" y="70" width="48" height="10" rx="5" fill="#C7D2FE" />
  <rect x="58" y="90" width="82" height="32" rx="8" fill="#EEF2FF" />
  <rect x="100" y="116" width="112" height="86" rx="14" fill="#FFFFFF" fill-opacity="0.92" />
  <rect x="116" y="132" width="54" height="10" rx="5" fill="#DDD6FE" />
  <rect x="116" y="152" width="80" height="34" rx="8" fill="#F5F3FF" />
  <circle cx="186" cy="84" r="24" fill="#10B981" stroke="#FFFFFF" stroke-width="6" />
  <circle cx="186" cy="84" r="7" fill="#FFFFFF" />
</svg>`;

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function measureDir(dir) {
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".orca") continue;
        walk(full);
      } else if (entry.isFile()) {
        fileCount++;
        totalBytes += fs.statSync(full).size;
      }
    }
  };
  walk(dir);
  return { fileCount, totalBytes };
}

async function generateIconPng(wasmPath, destPngPath) {
  const wasmBytes = fs.readFileSync(wasmPath);
  await initWasm(wasmBytes);
  const resvg = new Resvg(ICON_SVG, {
    fitTo: { mode: "width", value: 256 },
    font: { loadSystemFonts: false },
  });
  const rendered = resvg.render();
  const png = rendered.asPng();
  rendered.free();
  resvg.free();
  fs.mkdirSync(path.dirname(destPngPath), { recursive: true });
  fs.writeFileSync(destPngPath, Buffer.from(png));
}

function runViteBuild(outSubDir, baseUrl, htmlEntry) {
  const targetOut = path.join(outDir, outSubDir);
  const viteBin = path.join(rootDir, "node_modules/.bin/vite");
  const env = {
    ...process.env,
    VITE_BASE: baseUrl,
  };
  if (htmlEntry) {
    env.VITE_HTML_ENTRY = htmlEntry;
  } else {
    delete env.VITE_HTML_ENTRY;
  }
  execFileSync(viteBin, ["build", "--outDir", targetOut, "--emptyOutDir"], {
    cwd: rootDir,
    stdio: "inherit",
    env,
  });
  return targetOut;
}

function stripExternalFontLinks(htmlPath) {
  let html = fs.readFileSync(htmlPath, "utf-8");
  html = html.replace(/<link[^>]+fonts\.google[^>]*>\s*/gi, "");
  html = html.replace(/<link[^>]+fonts\.gstatic[^>]*>\s*/gi, "");
  fs.writeFileSync(htmlPath, html, "utf-8");
}

async function main() {
  console.log("[build-plugin] Building self-contained Orca plugin into orca-plugin/...");

  // Preserve .orca/ types directory if Orca dev watch/types already generated it
  const dotOrcaPath = path.join(outDir, ".orca");
  if (fs.existsSync(outDir)) {
    for (const entry of fs.readdirSync(outDir)) {
      if (entry === ".orca") continue;
      fs.rmSync(path.join(outDir, entry), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Copy manifest & static plugin assets
  fs.copyFileSync(
    path.join(rootDir, "plugin/orca-plugin.manifest.json"),
    path.join(outDir, "orca-plugin.json"),
  );
  fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, "plugin/assets/starter.canvas.json"),
    path.join(outDir, "assets/starter.canvas.json"),
  );

  // 2. Copy resvg.wasm & generate crisp 256x256 PNG plugin icon
  const wasmSrc = path.join(rootDir, "node_modules/@resvg/resvg-wasm/index_bg.wasm");
  if (!fs.existsSync(wasmSrc)) {
    throw new Error(`Missing @resvg/resvg-wasm binary at ${wasmSrc}`);
  }
  fs.mkdirSync(path.join(outDir, "dist"), { recursive: true });
  fs.copyFileSync(wasmSrc, path.join(outDir, "dist/resvg.wasm"));
  await generateIconPng(wasmSrc, path.join(outDir, "assets/icon.png"));

  // 3. Bundle Node trusted-worker (zero node_modules required at runtime; sharp stays optional)
  await esbuild.build({
    entryPoints: [path.join(rootDir, "plugin/worker.ts")],
    outfile: path.join(outDir, "dist/worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: false,
    minify: false,
    external: ["sharp"],
    banner: {
      js: 'import { createRequire as __dcCreateRequire } from "node:module"; const require = __dcCreateRequire(import.meta.url);',
    },
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  // 4. Build Vite web app for Embedded Browser / HTTP server (`web/`, base "/")
  runViteBuild("web", "/");

  // 5. Build Vite isolated Custom Editor bundle (`editor/`, relative base "./", no external font requests)
  const editorOut = runViteBuild("editor", "./");
  stripExternalFontLinks(path.join(editorOut, "index.html"));

  // 6. Build Vite isolated Native Orca Right-Sidebar bundle (`panel/`, relative base "./", zero external network)
  const panelOut = runViteBuild("panel", "./", "panel.html");
  const builtPanelHtml = path.join(panelOut, "panel.html");
  const finalPanelHtml = path.join(panelOut, "index.html");
  if (fs.existsSync(builtPanelHtml)) {
    fs.renameSync(builtPanelHtml, finalPanelHtml);
  }
  stripExternalFontLinks(finalPanelHtml);

  // 7. Copy Orca plugin tests so `orca plugin test ./orca-plugin` runs directly
  const testsSrc = path.join(rootDir, "plugin/tests");
  if (fs.existsSync(testsSrc)) {
    copyDirRecursive(testsSrc, path.join(outDir, "tests"));
  }

  const { fileCount, totalBytes } = measureDir(outDir);
  const totalMiB = (totalBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[build-plugin] Done! ${fileCount} files, ${totalMiB} MiB (Orca limits: <=2000 files, <=50 MiB).`,
  );
  if (fileCount > 2000) {
    throw new Error(`Plugin file count (${fileCount}) exceeds Orca's 2,000-file limit`);
  }
  if (totalBytes > 50 * 1024 * 1024) {
    throw new Error(`Plugin size (${totalMiB} MiB) exceeds Orca's 50 MiB limit`);
  }
  if (fs.existsSync(dotOrcaPath)) {
    console.log("[build-plugin] Preserved existing orca-plugin/.orca typings.");
  }
}

main().catch((err) => {
  console.error("[build-plugin] Failed:", err);
  process.exit(1);
});
