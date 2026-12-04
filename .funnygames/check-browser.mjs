// Dedicated two-prefix fixture. The production profile still allows only its
// original immutable release path; this test gives each release its own exact
// route while retaining one browser storage partition across the navigation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const infra = process.env.FUNNYGAMES_INFRA_DIR || path.join(root, ".platform");
const { chromium } = await import(
  pathToFileURL(path.join(infra, "node_modules/playwright/index.mjs"))
);
const { checkTerminalTanks } = await import(
  pathToFileURL(path.join(infra, "tools/game-checks-terminal.mjs"))
);
const first = `/releases/${"a".repeat(40)}-12-1/`;
const second = `/releases/${"b".repeat(40)}-13-1/`;
const parent = "https://portal.example.test/__terminal_check__";
const types = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".zip": "application/zip",
  ".mp3": "audio/mpeg",
  ".py": "text/x-python",
  ".bin": "application/octet-stream",
  ".txt": "text/plain",
};
const errors = [];
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const prefix = [first, second].find((candidate) =>
      pathname.startsWith(candidate),
    );
    if (!prefix) throw new Error(`Unexpected path: ${pathname}`);
    const rel = pathname.slice(prefix.length);
    assert.ok(rel && !rel.includes(".."));
    response.setHeader(
      "content-type",
      types[path.extname(rel)] || "application/octet-stream",
    );
    response.end(await readFile(path.join(root, "dist", rel)));
  } catch (error) {
    errors.push(error.message);
    response.writeHead(404);
    response.end("Not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  });
  context.setDefaultTimeout(120000);
  await context.grantPermissions(["local-network-access"], {
    origin: new URL(parent).origin,
  });
  let activePrefix = first;
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url === parent)
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><title>TerminalTanks persistence fixture</title><link rel="icon" href="data:,"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style><iframe title="terminal-tanks" sandbox="allow-scripts allow-same-origin" allow="autoplay;gamepad" src="${origin + activePrefix}index.html"></iframe>`,
      });
    if (/^https?:/.test(url) && !url.startsWith(origin + activePrefix)) {
      errors.push(`External or wrong-release runtime request: ${url}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto(parent);
  const child = async () =>
    page.frames().find((frame) => frame.url().startsWith(origin));
  await checkTerminalTanks({
    page,
    frame: page.frameLocator("iframe"),
    child,
    context,
  });
  let game = await child();
  const selected = await game.evaluate(() =>
    window.__term
      .plain()
      .split("\n")
      .find((row) => row.includes("SPECIAL ATTACK"))
      ?.includes("ON"),
  );
  activePrefix = second;
  await page.goto(parent);
  game = await child();
  await game.waitForFunction(
    () => document.querySelector("#chip").textContent === "ONLINE",
  );
  await page
    .frameLocator("iframe")
    .locator("#loader")
    .waitFor({ state: "hidden" });
  await game.waitForFunction(() =>
    ["BootScene", "TitleScene"].includes(window.__gs?.raw),
  );
  if (await game.evaluate(() => window.__gs.raw === "BootScene")) {
    await page.frameLocator("iframe").locator("#terminal textarea").focus();
    await page.keyboard.press("Enter");
  }
  await game.waitForFunction(() => window.__gs?.raw === "TitleScene");
  for (const [key, pattern, nextScene] of [
    ["Enter", "SELECT MISSION", "MenuScene"],
    ["ArrowDown", "^.*▶.*TWO PLAYER"],
    ["Enter", "TWO PLAYER RULES", "RulesScene"],
  ]) {
    let reached = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      reached = await game.evaluate(
        (source) => new RegExp(source, "m").test(window.__term.plain()),
        pattern,
      );
      if (reached) break;
      if (
        nextScene &&
        (await game.evaluate((name) => window.__gs?.raw === name, nextScene))
      ) {
        await game.waitForFunction(
          (source) => new RegExp(source, "m").test(window.__term.plain()),
          pattern,
        );
        reached = true;
        break;
      }
      await page.frameLocator("iframe").locator("#terminal textarea").focus();
      await page.keyboard.press(key);
      await page.waitForTimeout(1200);
    }
    assert.ok(reached, `Second release did not reach ${pattern}`);
  }
  const restored = await game.evaluate(() =>
    window.__term
      .plain()
      .split("\n")
      .find((row) => row.includes("SPECIAL ATTACK"))
      ?.includes("ON"),
  );
  assert.equal(
    restored,
    selected,
    "Second immutable release lost browser progress",
  );
  assert.deepEqual(
    errors,
    [],
    "Nested browser fixture had failed or external runtime requests",
  );
  console.log(
    "PASS TerminalTanks: keyboard aim/power/fire, local audio, IndexedDB reload and cross-release persistence",
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
