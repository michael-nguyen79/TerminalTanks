import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";

const adapter = new URL("./build.mjs", import.meta.url);
const releaseId = `${"a".repeat(40)}-12-1`;
const basePath = `/releases/${releaseId}/`;

test("release identity rejects malformed or mismatched immutable prefixes", async () => {
  assert.ok(
    await readFile(adapter).catch(() => null),
    "release adapter is missing",
  );
  const { releaseEnvironment } = await import(adapter);
  assert.deepEqual(
    releaseEnvironment({
      GAME_RELEASE_ID: releaseId,
      GAME_BASE_PATH: basePath,
    }),
    { releaseId, basePath },
  );
  for (const id of [
    undefined,
    "",
    releaseId.toUpperCase(),
    ` ${releaseId}`,
    `${"a".repeat(40)}-0-1`,
    `${"a".repeat(40)}-1-0`,
  ]) {
    assert.throws(
      () =>
        releaseEnvironment({ GAME_RELEASE_ID: id, GAME_BASE_PATH: basePath }),
      /GAME_RELEASE_ID/,
    );
  }
  for (const prefix of [
    undefined,
    "/",
    "/releases/other/",
    `${basePath}extra/`,
  ]) {
    assert.throws(
      () =>
        releaseEnvironment({
          GAME_RELEASE_ID: releaseId,
          GAME_BASE_PATH: prefix,
        }),
      /GAME_BASE_PATH/,
    );
  }
});

test("rejects modified vendored shell before changing an existing build", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "terminal-integrity-"));
  await mkdir(path.join(root, ".funnygames/web"), { recursive: true });
  await mkdir(path.join(root, "dist"));
  await writeFile(path.join(root, "dist/marker"), "keep this checked build");
  for (const name of ["build.mjs", "upstream-lock.json"])
    await writeFile(
      path.join(root, ".funnygames", name),
      await readFile(new URL(name, adapter)),
    );
  await writeFile(
    path.join(root, ".funnygames/web/index.html"),
    "tampered shell",
  );
  const run = spawnSync(
    process.execPath,
    [path.join(root, ".funnygames/build.mjs")],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GAME_RELEASE_ID: releaseId,
        GAME_BASE_PATH: basePath,
      },
    },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Vendored browser shell SHA256 mismatch/);
  assert.equal(
    await readFile(path.join(root, "dist/marker"), "utf8"),
    "keep this checked build",
  );
});

test("packages local Python source, complete audio, fixed saves and self-hosted runtime", async () => {
  const { packageGame } = await import(adapter);
  const root = await mkdtemp(path.join(os.tmpdir(), "terminal-package-"));
  const site = path.join(root, "upstream");
  const runtime = path.join(root, "runtime-input");
  for (const dir of [
    "tanks/__pycache__",
    ".funnygames/web",
    ".funnygames/notices",
    "upstream/audio",
    "upstream/data",
    "upstream/music/loop",
    "upstream/music/spec",
    "upstream/music/story/loop",
    "upstream/music/covers",
    "runtime-input",
  ])
    await mkdir(path.join(root, dir), { recursive: true });
  const shell = await readFile(
    new URL("./web/index.html", import.meta.url),
    "utf8",
  );
  await writeFile(path.join(root, ".funnygames/web/index.html"), shell);
  await writeFile(
    path.join(root, "terminaltanks.py"),
    "from tanks.web import *\n",
  );
  await writeFile(path.join(root, "tanks/web.py"), "WEB_API = 2\n");
  await writeFile(path.join(root, "tanks/__pycache__/old.pyc"), "private");
  await writeFile(path.join(root, "LICENSE"), "original game notice");
  await writeFile(
    path.join(root, ".funnygames/notices/runtime.txt"),
    "runtime notice",
  );
  for (const name of [
    "audio/sfx.json",
    "audio/sfx.mp3",
    "data/music.json",
    "music/main.mp3",
    "music/loop/main.mp3",
    "music/spec/main.bin",
    "music/story/main.mp3",
    "music/story/loop/main.mp3",
    "music/covers/main.png",
  ])
    await writeFile(path.join(site, name), name);
  await writeFile(
    path.join(site, "data/music.json"),
    JSON.stringify({
      songs: [{ id: "main", a: "music/main.mp3", story: true }],
    }),
  );
  for (const name of [
    "pyodide.js",
    "pyodide.asm.js",
    "pyodide.asm.wasm",
    "pyodide-lock.json",
    "python_stdlib.zip",
  ])
    await writeFile(path.join(runtime, name), name);
  await packageGame(root, site, runtime, { basePath });
  const dist = path.join(root, "dist");
  assert.equal(
    await readFile(path.join(dist, "tanks/web.py"), "utf8"),
    "WEB_API = 2\n",
  );
  assert.deepEqual(
    JSON.parse(await readFile(path.join(dist, "terminaltanks.json"), "utf8")),
    { complete: true, files: ["tanks/web.py"] },
  );
  assert.deepEqual(await readdir(path.join(dist, "tanks")), ["web.py"]);
  assert.equal(
    await readFile(path.join(dist, "LICENSE.txt"), "utf8"),
    "original game notice",
  );
  assert.equal(
    await readFile(path.join(dist, "notices/runtime.txt"), "utf8"),
    "runtime notice",
  );
  assert.equal(
    await readFile(path.join(dist, "music/story/loop/main.mp3"), "utf8"),
    "music/story/loop/main.mp3",
  );
  await assert.rejects(
    readFile(path.join(dist, "music/covers/main.png")),
    /ENOENT/,
  );
  const html = await readFile(path.join(dist, "index.html"), "utf8");
  assert.match(html, /new URL\('runtime\/', location.href\).href/);
  assert.match(html, /const HOME = '\/home\/terminaltanks'/);
  assert.match(html, /terminaltanks.web.prefs/);
  assert.doesNotMatch(
    html,
    /cdn.jsdelivr.net|pyodide-cdn2|micropip|loadPackagesFromImports/,
  );
  assert.match(html, /created by/);
  await rm(path.join(site, "music/loop/main.mp3"));
  await assert.rejects(
    packageGame(root, site, runtime, { basePath }),
    /Missing soundtrack asset: music\/loop\/main.mp3/,
  );
});
