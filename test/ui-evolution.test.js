const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { runEvolution } = require("../agent/evolution");
const { evaluateUI } = require("../agent/evaluators/ui");
const { mutateUI, enhanceContrast, resolveMarkerCollisions } = require("../agent/ui-mutator");
const { makeExperimentLog } = require("../lib/experiments");
const { buildExperimentLessons, buildSystemPrompt } = require("../lib/icl");

const evaluateCandidate = async (c) => evaluateUI(c.html, { css: c.css, markers: c.markers, regions: c.regions, viewport: c.viewport });

test("a low-contrast palette converges through automated contrast-repair trials", async () => {
  const baseline = {
    html: "<div><h1>Takeoff</h1><button>Upload</button></div>",
    // Deliberately unreadable: mid-gray on mid-gray in both themes.
    css: `:root { --bg: #767676; --bg-panel: #6f6f6f; --text: #8a8a8a; --text-dim: #909090; --text-muted: #7e7e7e; --accent: #e2664f; --accent-contrast: #757575; }`,
  };
  const first = await evaluateCandidate(baseline);
  assert.ok(first.score < 60, "the starting palette must actually be bad");

  const result = await runEvolution({
    goal: "repair takeoff dashboard contrast",
    baseline,
    mutate: mutateUI,
    evaluate: evaluateCandidate,
    targetScore: 90,
    maxTrials: 5,
  });

  assert.equal(result.converged, true, JSON.stringify(result.history));
  assert.ok(result.bestScore >= 90);
  assert.ok(result.scoreDelta > 0, "the run must record a real measured improvement");
  // The repaired palette must genuinely clear the evaluator, not game it.
  const final = await evaluateCandidate(result.best);
  assert.equal(final.defects.filter((d) => d.code === "low_contrast").length, 0);
});

test("marker collisions are repaired by deterministic geometry, not chance", async () => {
  const baseline = {
    html: "<div>sheet</div>",
    css: `:root { --bg: #16171c; --text: #e6e6e4; }`,
    viewport: { w: 2000, h: 1500 },
    regions: [{ x: 200, y: 200, w: 400, h: 60, keepClear: true, label: "dimension string" }],
    markers: [{ x: 250, y: 210, w: 120, h: 40, label: "412.6 SF" }],
  };
  const result = await runEvolution({
    goal: "clear annotation collisions on sheet A211",
    baseline,
    mutate: mutateUI,
    evaluate: evaluateCandidate,
    targetScore: 95,
    maxTrials: 3,
  });
  assert.equal(result.converged, true);
  const marker = result.best.markers[0];
  assert.ok(marker.y >= 260, "the callout must be moved below the keep-clear region");
  // Determinism: the same run reproduces the same repaired geometry.
  const again = resolveMarkerCollisions(baseline.markers, baseline.regions);
  assert.deepEqual(again[0], marker);
});

test("a mutation that regresses the layout is rolled back, never retained", async () => {
  let sabotaged = false;
  const baseline = {
    html: "<div><button>Save</button></div>",
    css: `:root { --bg: #767676; --text: #8a8a8a; }`,
  };
  const rolledBack = [];
  const result = await runEvolution({
    goal: "rollback on layout regression",
    baseline,
    mutate: async (best, evaluation, trial) => {
      if (trial === 1) {
        // Sabotage: strip the button's label — an accessibility regression.
        sabotaged = true;
        return { ...best, html: "<div><button><svg></svg></button></div>" };
      }
      return mutateUI(best, evaluation, trial);
    },
    evaluate: evaluateCandidate,
    rollback: async (candidate) => rolledBack.push(candidate),
    targetScore: 90,
    maxTrials: 4,
  });

  assert.ok(sabotaged);
  assert.ok(rolledBack.length >= 1, "the regressed candidate must be rolled back");
  assert.ok(!result.best.html.includes("<svg></svg>"), "the regression is never retained as best");
  assert.equal(result.converged, true, "later honest trials still converge");
});

test("a converged UI run writes a learned principle that reaches prompt injection", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ui-evolution-test-")), "experiments.jsonl");
  const log = makeExperimentLog(logPath);
  const result = await runEvolution({
    goal: "contrast repair for the takeoffs dashboard",
    baseline: { html: "<div>x</div>", css: `:root { --bg: #767676; --text: #8a8a8a; }` },
    mutate: mutateUI,
    evaluate: evaluateCandidate,
    targetScore: 90,
    maxTrials: 5,
  });
  assert.equal(result.converged, true);

  const entry = log.append({
    ...result,
    learnedPrinciples: [
      `Contrast repair converged in ${result.trials} trial(s): moving text tokens toward the background's opposite luminance pole cleared every WCAG floor (${result.baselineScore} -> ${result.bestScore}).`,
    ],
  });
  assert.equal(entry.outcome, "converged");
  assert.equal(entry.iterations, result.trials);
  assert.equal(entry.finalScore, result.bestScore);

  const lessons = buildExperimentLessons({ experiments: log.readAll() });
  const { prompt } = buildSystemPrompt({ core: "core", lessons });
  assert.match(prompt, /Contrast repair converged/);
});

test("enhanceContrast is a no-op on defect lists it has no repair for", () => {
  const css = `:root { --text: #8a8a8a; --bg: #767676; }`;
  assert.equal(enhanceContrast(css, [{ code: "unclosed_tag" }]), css);
  assert.equal(enhanceContrast(css, []), css);
});

test("a light-theme contrast repair writes the light block and never clobbers the dark token", async () => {
  const baseline = {
    html: "<div>x</div>",
    // Dark palette is fine; the light block's text override is unreadable.
    css: `:root { --bg: #16171c; --text: #e6e6e4; }\n[data-theme="light"] { --bg: #f5f3ef; --text: #d8d5d0; }`,
  };
  const result = await runEvolution({
    goal: "repair the light theme only",
    baseline,
    mutate: mutateUI,
    evaluate: evaluateCandidate,
    targetScore: 90,
    maxTrials: 4,
  });
  assert.equal(result.converged, true, JSON.stringify(result.history));
  const repaired = result.best.css;
  const rootHalf = repaired.split('[data-theme="light"]')[0];
  assert.ok(rootHalf.includes("--text: #e6e6e4;"), "the dark token must survive a light-theme repair untouched");
  const final = await evaluateCandidate(result.best);
  assert.ok(!final.defects.some((d) => d.code === "low_contrast"));
});

test("a light block that PRECEDES root rules is still read and written correctly", async () => {
  const css = `[data-theme="light"] { --bg: #f5f3ef; --text: #d8d5d0; }\n:root { --bg: #16171c; --text: #e6e6e4; }`;
  const evalResult = await evaluateCandidate({ html: "<div>x</div>", css });
  const lightDefect = evalResult.defects.find((d) => d.code === "low_contrast" && d.meta.theme === "light");
  assert.ok(lightDefect, "the unreadable light pair must be detected regardless of block order");

  const repaired = enhanceContrast(css, [lightDefect]);
  const lightBlock = /\[data-theme="light"\]\s*\{([^}]*)\}/.exec(repaired)[1];
  assert.ok(!lightBlock.includes("#d8d5d0"), "the light token itself is rewritten");
  assert.ok(repaired.includes("--text: #e6e6e4;"), "the root token is untouched");
});

test("collision resolution clamps into the viewport and cannot land in another keep-clear region", () => {
  const regions = [
    { x: 0, y: 100, w: 400, h: 60, keepClear: true },
    { x: 0, y: 164, w: 400, h: 60, keepClear: true }, // directly below the first
  ];
  const moved = resolveMarkerCollisions([{ x: 10, y: 110, w: 50, h: 30 }], regions, { w: 500, h: 260 });
  const m = moved[0];
  const inRegion = (r) => m.x < r.x + r.w && m.x + m.w > r.x && m.y < r.y + r.h && m.y + m.h > r.y;
  assert.ok(!inRegion(regions[0]) && !inRegion(regions[1]), "the marker must clear BOTH stacked regions");
  assert.ok(m.y + m.h <= 260, "the marker stays inside the viewport");
});

test("small_target defects are repaired by raising the explicit dimension, and the run converges", async () => {
  const baseline = {
    html: "<div><button>Go</button></div>",
    css: `:root { --bg: #16171c; --text: #e6e6e4; } button.icon { width: 20px; height: 20px; }`,
  };
  const result = await runEvolution({
    goal: "clear touch-target floors",
    baseline,
    mutate: mutateUI,
    evaluate: evaluateCandidate,
    targetScore: 95,
    maxTrials: 3,
  });
  assert.equal(result.converged, true, JSON.stringify(result.history));
  assert.match(result.best.css, /width: 44px/);
  assert.match(result.best.css, /height: 44px/);
});
