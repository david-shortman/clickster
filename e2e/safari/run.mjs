// Compiles main.swift and runs it once per answer to the permission prompt.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_PORT, startFixtureServer } from "../server.js";

const here = dirname(fileURLToPath(import.meta.url));
const host = join(mkdtempSync(join(tmpdir(), "clickster-safari-")), "host");
execFileSync("swiftc", ["-swift-version", "5", join(here, "main.swift"), "-o", host], {
  stdio: ["ignore", "inherit", "ignore"],
});
const server = await startFixtureServer();
const run = (mode) =>
  new Promise((done) => {
    const args = [mode, resolve(here, "../../dist/safari"), String(FIXTURE_PORT)];
    const child = spawn(host, args, { timeout: 60000 });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => {
      console.log(`\npermission prompt: ${mode}\n${out}`);
      done(code === 0);
    });
  });
const passed = await Promise.all(["grant", "deny", "never"].map(run));
server.close();
process.exit(passed.every(Boolean) ? 0 : 1);
