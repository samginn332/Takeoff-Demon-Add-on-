const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "takeoff-ui-test-"));
process.env.UPLOAD_DIR = uploadDir;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.AUTH_USERNAME;
delete process.env.AUTH_PASSWORD;

const request = require("supertest");
const app = require("../server.js");
const { makeExperimentLog } = require("../lib/experiments");

after(() => fs.rmSync(uploadDir, { recursive: true, force: true }));

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const PAGES = ["index.html", "takeoff.html", "takeoffs.html", "reports.html", "contracts.html"];

// --- Served assets ---

test("the dashboard page serves with its structural elements intact", async () => {
  const res = await request(app).get("/");
  assert.equal(res.status, 200);
  const html = res.text;
  for (const id of ["dashStats", "telemetry", "telemetryBody", "dropzone", "form", "history", "result"]) {
    assert.ok(html.includes(`id="${id}"`), `index.html must contain #${id}`);
  }
  assert.ok(html.includes('src="/app.js"'), "the shared script must be loaded");
});

test("app.js serves and implements persisted theme toggling", async () => {
  const res = await request(app).get("/app.js");
  assert.equal(res.status, 200);
  assert.match(res.text, /data-theme|dataset\.theme/);
  assert.match(res.text, /td-theme/, "the theme choice must persist under a stable storage key");
  assert.match(res.text, /themeToggle/, "the toggle button must be created");
});

test("theme.css defines a complete light theme override", async () => {
  const res = await request(app).get("/theme.css");
  assert.equal(res.status, 200);
  assert.match(res.text, /\[data-theme="light"\]/);
  // Every variable the dark root defines must be overridden in light mode —
  // a missing one silently renders dark-on-light unreadable text.
  const root = res.text.match(/:root \{([\s\S]*?)\n\}/)[1];
  const light = res.text.match(/\[data-theme="light"\] \{([\s\S]*?)\n\}/)[1];
  const varNames = [...root.matchAll(/--([a-z-]+):/g)].map((m) => m[1])
    .filter((v) => !["font-mono", "ease", "shadow-accent-glow"].includes(v)); // theme-invariant
  for (const name of varNames) {
    assert.ok(light.includes(`--${name}:`), `light theme must override --${name}`);
  }
  assert.ok(!res.text.includes("#f2f2f0"), "no hardcoded dark-only text colors may remain");
});

test("every page loads the shared theme script and the pre-paint theme snippet", () => {
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, page), "utf8");
    assert.ok(html.includes('src="/app.js"'), `${page} must load /app.js`);
    assert.ok(html.includes('href="/theme.css"'), `${page} must load the design system`);
    // The inline snippet must run BEFORE the stylesheet or light-theme users
    // get a dark flash on every navigation.
    const inlineAt = html.indexOf('localStorage.getItem("td-theme")');
    const cssAt = html.indexOf('href="/theme.css"');
    assert.ok(inlineAt !== -1 && inlineAt < cssAt, `${page} must set the theme before first paint`);
  }
});

test("dashboard stats treat report rates as the percentages they already are", () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  assert.ok(!html.includes("reviewRate * 100"), "rates.* are 0-100 already — multiplying inflates 100x");
  assert.ok(html.includes("Math.round(report.rates.reviewRate)"));
});

test("telemetry never stays stuck on Loading after a failed fetch", () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  assert.ok(html.includes("Telemetry unavailable"), "a fallback message must replace Loading…");
  assert.ok(html.includes("finally"), "the fallback must run on every exit path");
});

test("no hardcoded dark-only backgrounds survive outside the palette definitions", () => {
  const css = fs.readFileSync(path.join(PUBLIC_DIR, "theme.css"), "utf8");
  const withoutRoot = css.replace(/:root \{[\s\S]*?\n\}/, "");
  assert.ok(!withoutRoot.includes("#1c1d23"), "component rules must use tokens, not the dark input hex");
});

// --- Endpoint wiring ---

test("the dashboard is wired to real telemetry endpoints only", () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  assert.ok(html.includes('"/api/reports/corrections"'), "stats must come from the corrections report");
  assert.ok(html.includes('"/api/experiments"'), "telemetry must come from the experiment log");
  assert.ok(html.includes("criticIssues"), "critic findings must surface in the upload result");
  assert.ok(html.includes("repaired"), "reflexion auto-repair must surface in the upload result");
});

test("telemetry data served to the dashboard round-trips from the experiment log", async () => {
  const log = makeExperimentLog(path.join(uploadDir, "data", "experiments.jsonl"));
  log.append({ goal: "ui telemetry round-trip", outcome: "converged", finalScore: 96, learnedPrinciples: ["works"] });

  const res = await request(app).get("/api/experiments");
  assert.equal(res.status, 200);
  const found = res.body.experiments.find((e) => e.goal === "ui telemetry round-trip");
  assert.ok(found);
  assert.equal(found.finalScore, 96);
});

// --- Regression: the verified takeoff canvas flow is untouched ---

test("the takeoff canvas page keeps every element its verified flow depends on", () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "takeoff.html"), "utf8");
  for (const id of [
    "canvas",
    "canvasWrap",
    "calibrateControls",
    "confirmCalibration",
    "resetCalibration",
    "traceControls",
    "finishTrace",
    "undoPoint",
    "startArea",
    "startLength",
    "saveControls",
    "saveTakeoff",
    "fullscreenToggle",
    "pageControls",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `takeoff.html must keep #${id} — the verified flow depends on it`);
  }
});
