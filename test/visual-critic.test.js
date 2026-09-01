const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { evaluateUI, contrastRatio, parseColor, MIN_TARGET_PX } = require("../agent/evaluators/ui");

const GOOD_CSS = `:root { --bg: #16171c; --bg-panel: #1a1b21; --text: #e6e6e4; --text-dim: #c9cacb; --text-muted: #8a8d93; --accent: #e2664f; --accent-contrast: #16171c; }`;

test("contrast math matches WCAG reference values", () => {
  // Black on white is the canonical 21:1.
  assert.equal(contrastRatio(parseColor("#000"), parseColor("#fff")).toFixed(1), "21.0");
  assert.equal(contrastRatio(parseColor("#ffffff"), parseColor("#000000")).toFixed(1), "21.0");
  // Same color is 1:1.
  assert.equal(contrastRatio(parseColor("#777"), parseColor("#777")).toFixed(1), "1.0");
  // Translucent foreground composites over the background before measuring.
  const translucent = contrastRatio(parseColor("rgba(255,255,255,0.5)"), parseColor("#000"));
  assert.ok(translucent > 1 && translucent < 21);
});

test("a readable palette and clean markup score high", () => {
  const { score, defects } = evaluateUI(`<div><h1>Takeoff</h1><button>Upload</button></div>`, { css: GOOD_CSS });
  assert.equal(defects.length, 0, JSON.stringify(defects));
  assert.equal(score, 100);
});

test("low-contrast token pairs are flagged with measured ratios, in both themes", () => {
  const badCss = `:root { --bg: #767676; --text: #8a8a8a; } [data-theme="light"] { --bg: #f5f3ef; --text: #d8d5d0; }`;
  const { defects } = evaluateUI("<div>x</div>", { css: badCss });
  const contrast = defects.filter((d) => d.code === "low_contrast");
  assert.equal(contrast.length, 2, "both the dark and light pairing must be flagged");
  assert.ok(contrast.every((d) => d.severity === "major" && d.meta.ratio < 4.5));
  assert.deepEqual(contrast.map((d) => d.meta.theme).sort(), ["dark", "light"]);
});

test("markup defects: unclosed, stray, and misnested tags", () => {
  // A close that jumps across open inner tags implicitly closes them
  // (browser semantics) — reported as misnesting, listing the casualties.
  const misnested = evaluateUI(`<div><section><p>text</div></span>`, { css: GOOD_CSS });
  const codes = misnested.defects.map((d) => d.code);
  assert.ok(codes.includes("misnested_tag"), "closing div across open section/p");
  assert.ok(misnested.defects.some((d) => d.code === "misnested_tag" && /section, p/.test(d.message)));
  assert.ok(codes.includes("stray_close_tag"), "the span was never opened");

  // A tag that simply never closes is the unclosed case.
  const unclosed = evaluateUI(`<div><p>text`, { css: GOOD_CSS });
  assert.equal(unclosed.defects.filter((d) => d.code === "unclosed_tag").length, 2);
});

test("script content cannot trip the tag checker; inline hardcoded colors are flagged", () => {
  const html = `<div style="color:#ff0000">x</div><div style="display:none">y</div><script>if (1 < 2) { const t = "</div>"; }</script>`;
  const { defects } = evaluateUI(html, { css: GOOD_CSS });
  assert.equal(defects.filter((d) => d.code === "inline_hardcoded_color").length, 1, "only the color style is a violation");
  assert.ok(!defects.some((d) => d.code === "stray_close_tag"), "script bodies must be stripped before balancing");
});

test("accessibility: missing alt, unlabeled button, unlabeled input", () => {
  const html = `<img src="x.png"><button aria-label="ok"><svg></svg></button><button><svg></svg></button><input id="naked" type="text">`;
  const { defects } = evaluateUI(html, { css: GOOD_CSS });
  const codes = defects.map((d) => d.code);
  assert.ok(codes.includes("img_missing_alt"));
  assert.equal(defects.filter((d) => d.code === "unlabeled_button").length, 1, "the aria-labeled button passes");
  assert.ok(codes.includes("unlabeled_input"));
});

test("explicit sub-44px interactive targets are flagged; padding-based sizing passes", () => {
  const small = evaluateUI("<button>x</button>", { css: `button.tiny { height: 20px; }` });
  assert.ok(small.defects.some((d) => d.code === "small_target" && d.message.includes("20px")));

  const padded = evaluateUI("<button>x</button>", { css: `button { padding: 0.55rem 1rem; }` });
  assert.ok(!padded.defects.some((d) => d.code === "small_target"));
  assert.ok(MIN_TARGET_PX === 44);
});

test("declared-geometry checks: keep-clear collisions, marker overlap, viewport escape", () => {
  const { defects } = evaluateUI("<div>x</div>", {
    css: GOOD_CSS,
    viewport: { w: 1000, h: 800 },
    regions: [{ x: 100, y: 100, w: 200, h: 50, keepClear: true, label: "dimension string" }],
    markers: [
      { x: 150, y: 110, w: 80, h: 30, label: "sqft callout" }, // collides with keep-clear
      { x: 155, y: 112, w: 80, h: 30 }, // overlaps marker 1
      { x: 990, y: 790, w: 40, h: 40 }, // escapes the viewport
    ],
  });
  const codes = defects.map((d) => d.code);
  assert.ok(codes.includes("marker_collision"));
  assert.ok(codes.includes("marker_overlap"));
  assert.ok(codes.includes("marker_out_of_viewport"));
});

test("media-guarded three-block theme CSS reads the REAL light palette, not the dark guard", () => {
  // The modern pattern: bare :root light-ish tokens, a :root:not([data-theme="light"])
  // dark guard, then the [data-theme="light"] toggle block. First-match
  // slicing used to read the guard's tokens and score white-on-white as 100.
  const css = `
    :root { --bg: #ffffff; --text: #202020; }
    :root:not([data-theme="light"]) { --bg: #16171c; --text: #e6e6e4; }
    [data-theme="light"] { --bg: #ffffff; --text: #ffffff; }
  `;
  const { defects } = evaluateUI("<div>x</div>", { css });
  assert.ok(
    defects.some((d) => d.code === "low_contrast" && d.meta.theme === "light"),
    "the white-on-white light block must be flagged"
  );
});

test("a :root mention inside a comment cannot hijack token extraction", () => {
  const css = `/* :root palette */ body { margin: 0 } :root { --text: #161616; --bg: #161616; }`;
  const { defects } = evaluateUI("<div>x</div>", { css });
  assert.ok(defects.some((d) => d.code === "low_contrast"), "the real 1:1 palette must be flagged");
});

test("a crafted input id can neither crash the evaluator nor mask later geometry checks", () => {
  const html = `<input id="row(" type="text"><input id="(a+)+b${"a".repeat(40)}!" type="text">`;
  const result = evaluateUI(html, {
    css: GOOD_CSS,
    viewport: { w: 500, h: 500 },
    regions: [{ x: 0, y: 0, w: 100, h: 100, keepClear: true }],
    markers: [{ x: 10, y: 10, w: 50, h: 50 }],
  });
  assert.ok(!result.defects.some((d) => d.code === "evaluator_error"), "no throw, no masking");
  assert.ok(result.defects.some((d) => d.code === "marker_collision"), "geometry checks still ran");
});

test("an id-less input wrapped in a label is labeled; data-* attributes never satisfy real ones", () => {
  const wrapped = evaluateUI(`<label>Name <input type="text"></label>`, { css: GOOD_CSS });
  assert.ok(!wrapped.defects.some((d) => d.code === "unlabeled_input"), "the idiomatic wrap pattern passes");

  const fakeAlt = evaluateUI(`<img data-alt="x" src="y.png">`, { css: GOOD_CSS });
  assert.ok(fakeAlt.defects.some((d) => d.code === "img_missing_alt"), "data-alt is not alt");
});

test("selector matching: .a-set is not an anchor, unquoted trailing slash is not self-closing", () => {
  const notAnchor = evaluateUI("<div>x</div>", { css: `.a-set { height: 10px; }` });
  assert.ok(!notAnchor.defects.some((d) => d.code === "small_target"));

  const mediaAnchor = evaluateUI("<div>x</div>", { css: `@media (max-width: 600px) { a.nav { height: 20px; } }` });
  assert.ok(mediaAnchor.defects.some((d) => d.code === "small_target"), "rules inside @media are checked");

  const slash = evaluateUI(`<div><a href=docs/>link</a></div>`, { css: GOOD_CSS });
  assert.ok(!slash.defects.some((d) => d.code === "stray_close_tag"), "href=docs/ is not a self-closing tag");
});

test("translucent panel backgrounds composite over the page ground before measuring", () => {
  // rgba(255,255,255,0.05) over near-black stays near-black: light text passes.
  const okCss = `:root { --bg: #101010; --bg-panel: rgba(255,255,255,0.05); --text-dim: #e6e6e4; --text: #e6e6e4; }`;
  const ok = evaluateUI("<div>x</div>", { css: okCss });
  assert.ok(!ok.defects.some((d) => d.code === "low_contrast"));

  // The same translucent panel measured as OPAQUE white would have passed
  // dark text — composited over near-black it must fail.
  const badCss = `:root { --bg: #101010; --bg-panel: rgba(255,255,255,0.05); --text-dim: #202020; --text: #e6e6e4; }`;
  const bad = evaluateUI("<div>x</div>", { css: badCss });
  assert.ok(bad.defects.some((d) => d.code === "low_contrast" && d.meta.fg === "text-dim"));
});

test("the evaluator never throws on garbage and reports score 0 at worst", () => {
  for (const garbage of [null, undefined, 12345, "<<<<>>>>", { nonsense: true }]) {
    const result = evaluateUI(garbage, { css: garbage, markers: garbage, viewport: garbage });
    assert.ok(Number.isFinite(result.score) && result.score >= 0 && result.score <= 100);
    assert.ok(Array.isArray(result.defects));
  }
});

test("the shipped theme palette passes its own contrast floors in both themes", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "theme.css"), "utf8");
  const { defects } = evaluateUI("<div>x</div>", { css });
  const contrast = defects.filter((d) => d.code === "low_contrast");
  assert.deepEqual(contrast, [], "the deployed palette must clear the floors the evaluator enforces");
});
