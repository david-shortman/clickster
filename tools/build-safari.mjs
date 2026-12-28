#!/usr/bin/env node
// Stage the Safari variant in dist/safari/, which the Xcode project
// (Clickster/Clickster.xcodeproj) bundles into the app extension. Run it before
// building in Xcode.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FILES, safari, stageDir } from "./store-manifest.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mv2 = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
stageDir(root, join(root, "dist", "safari"), safari(mv2), FILES);
console.log("built dist/safari/ (for the Xcode project)");
