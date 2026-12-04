import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function releaseEnvironment(env = process.env) {
  const releaseId = env.GAME_RELEASE_ID;
  if (
    typeof releaseId !== "string" ||
    releaseId !== releaseId.trim() ||
    !/^[a-f0-9]{40}-[1-9][0-9]*-[1-9][0-9]*$/.test(releaseId)
  )
    throw new Error(
      "GAME_RELEASE_ID must be {lowercase sha40}-{positive run id}-{positive attempt}.",
    );
  const basePath = env.GAME_BASE_PATH;
  if (basePath !== `/releases/${releaseId}/`)
    throw new Error(
      "GAME_BASE_PATH must exactly match /releases/{GAME_RELEASE_ID}/.",
    );
  return { releaseId, basePath };
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function download(entry, cache) {
  await mkdir(cache, { recursive: true });
  const archive = path.join(cache, `${entry.sha256}.archive`);
  if ((await digest(archive).catch(() => "")) !== entry.sha256) {
    const response = await fetch(entry.url);
    if (!response.ok)
      throw new Error(
        `Dependency download failed: ${entry.url}: ${response.status}`,
      );
    const temp = `${archive}.tmp`;
    await pipeline(response.body, createWriteStream(temp));
    if ((await digest(temp)) !== entry.sha256) {
      await rm(temp, { force: true });
      throw new Error(`Dependency SHA256 mismatch: ${entry.url}`);
    }
    await rename(temp, archive);
  }
  // Re-extract verified archives each build: a stale or modified extracted cache
  // must never bypass integrity checking.
  const output = path.join(cache, entry.sha256);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const extracted = spawnSync(
    "tar",
    ["-xf", archive, "--strip-components=1", "-C", output],
    { stdio: "inherit" },
  );
  if (extracted.error) throw extracted.error;
  if (extracted.status !== 0)
    throw new Error(`Dependency extraction failed: ${entry.url}`);
  return output;
}

async function copyTree(source, output, include, prefix = "") {
  const result = [];
  for (const entry of (await readdir(source, { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    if (entry.name === "__pycache__") continue;
    const rel = prefix + entry.name;
    if (entry.isDirectory())
      result.push(
        ...(await copyTree(
          path.join(source, entry.name),
          output,
          include,
          `${rel}/`,
        )),
      );
    else if (entry.isFile() && include(rel)) {
      await mkdir(path.dirname(path.join(output, rel)), { recursive: true });
      await copyFile(path.join(source, entry.name), path.join(output, rel));
      result.push(rel);
    }
  }
  return result;
}

export async function packageGame(root, site, runtime, { basePath }) {
  const music = JSON.parse(
    await readFile(path.join(site, "data/music.json"), "utf8"),
  );
  for (const song of music.songs) {
    if (!/^music\/[a-z0-9_-]+\.mp3$/.test(song.a))
      throw new Error(`Invalid soundtrack path: ${song.a}`);
    const assets = [
      song.a,
      song.a.replace("music/", "music/loop/"),
      song.a.replace("music/", "music/spec/").replace(/\.mp3$/, ".bin"),
    ];
    if (song.story)
      assets.push(
        song.a.replace("music/", "music/story/"),
        song.a.replace("music/", "music/story/loop/"),
      );
    for (const asset of assets)
      if (!(await stat(path.join(site, asset)).catch(() => null))?.isFile())
        throw new Error(`Missing soundtrack asset: ${asset}`);
  }
  const output = path.join(root, "dist");
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  let html = await readFile(
    path.join(root, ".funnygames/web/index.html"),
    "utf8",
  );
  html = html.replace(
    "['https://cdn.jsdelivr.net/pyodide/v0.26.4/full/', 'https://pyodide-cdn2.iodide.io/v0.26.4/full/']",
    "[new URL('runtime/', location.href).href]",
  );
  const depStart = html.indexOf("const DEP_ALIAS =");
  const depEnd = html.indexOf("const SAFE_PATH =", depStart);
  if (depStart < 0 || depEnd < 0)
    throw new Error("Pinned shell dependency boundary changed");
  html =
    html.slice(0, depStart) +
    "async function ensureDeps() {}\n" +
    html.slice(depEnd);
  html = html.replace(
    '<a class="btn" href="home.html" title="Back to the TerminalTanks site"',
    '<a class="btn" href="notices/index.html" title="TerminalTanks source and licenses"',
  );
  if (
    /cdn.jsdelivr.net|pyodide-cdn2|micropip|loadPackagesFromImports/.test(html)
  )
    throw new Error("External Python runtime dependency remains");
  if (!basePath.startsWith("/releases/"))
    throw new Error("Missing immutable release base");
  await writeFile(path.join(output, "index.html"), html);
  await copyFile(
    path.join(root, "terminaltanks.py"),
    path.join(output, "terminaltanks.py"),
  );
  const python = await copyTree(
    path.join(root, "tanks"),
    path.join(output, "tanks"),
    (rel) => rel.endsWith(".py"),
  );
  await writeFile(
    path.join(output, "terminaltanks.json"),
    JSON.stringify(
      { complete: true, files: python.map((rel) => `tanks/${rel}`).sort() },
      null,
      2,
    ) + "\n",
  );
  for (const rel of ["audio/sfx.json", "audio/sfx.mp3", "data/music.json"]) {
    await mkdir(path.dirname(path.join(output, rel)), { recursive: true });
    await copyFile(path.join(site, rel), path.join(output, rel));
  }
  await copyTree(
    path.join(site, "music"),
    path.join(output, "music"),
    (rel) => /\.mp3$/.test(rel) || /^spec\/[^/]+\.bin$/.test(rel),
  );
  for (const name of [
    "pyodide.js",
    "pyodide.asm.js",
    "pyodide.asm.wasm",
    "pyodide-lock.json",
    "python_stdlib.zip",
  ]) {
    await mkdir(path.join(output, "runtime"), { recursive: true });
    await copyFile(
      path.join(runtime, name),
      path.join(output, "runtime", name),
    );
  }
  await copyFile(path.join(root, "LICENSE"), path.join(output, "LICENSE.txt"));
  await copyTree(
    path.join(root, ".funnygames/notices"),
    path.join(output, "notices"),
    () => true,
  );
}

async function main() {
  const release = releaseEnvironment();
  const root = fileURLToPath(new URL("../", import.meta.url));
  const lock = JSON.parse(
    await readFile(new URL("./upstream-lock.json", import.meta.url), "utf8"),
  );
  if (
    (await digest(path.join(root, ".funnygames/web/index.html"))) !==
    lock.shellSha256
  )
    throw new Error("Vendored browser shell SHA256 mismatch");
  const cache = path.join(root, ".cache/funnygames");
  const [site, runtime] = await Promise.all([
    download(lock.site, cache),
    download(lock.runtime, cache),
  ]);
  const songs = spawnSync(
    "python3",
    [
      "-c",
      "import json; import terminaltanks; from tanks.content.songs import SONGS; print(json.dumps(sorted(SONGS)))",
    ],
    { cwd: root, encoding: "utf8" },
  );
  if (songs.error) throw songs.error;
  if (songs.status !== 0)
    throw new Error(`Could not read local soundtrack: ${songs.stderr}`);
  const index = JSON.parse(
    await readFile(path.join(site, "data/music.json"), "utf8"),
  );
  if (
    JSON.stringify(JSON.parse(songs.stdout)) !==
    JSON.stringify(index.songs.map((song) => song.id).sort())
  )
    throw new Error(
      "Pinned soundtrack does not match local game songs; update upstream-lock.json",
    );
  await packageGame(root, site, runtime, release);
  await copyFile(
    path.join(site, "LICENSE"),
    path.join(root, "dist/notices/terminaltanks-site.txt"),
  );
  console.log(`Built TerminalTanks at ${release.basePath}`);
}

if (import.meta.main) await main();
