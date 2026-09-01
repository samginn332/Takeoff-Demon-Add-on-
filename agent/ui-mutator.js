// Deterministic UI mutation engine: transforms a {html, css} candidate in
// response to evaluateUI defects. No randomness anywhere — the defect list
// picks the repair strategy, and the trial number only varies the untargeted
// fallback nudges, so evolution runs are reproducible. The contrast repair
// re-uses the evaluator's own WCAG math: mutator and evaluator sharing one
// metric is what makes convergence real rather than coincidental.

const { parseColor, contrastRatio } = require("./evaluators/ui");

const MIN_TARGET_PX = 44;

function toHex({ r, g, b }) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function mix(color, pole, fraction) {
  return {
    r: color.r + (pole.r - color.r) * fraction,
    g: color.g + (pole.g - color.g) * fraction,
    b: color.b + (pole.b - color.b) * fraction,
    a: 1,
  };
}

const WHITE = { r: 255, g: 255, b: 255, a: 1 };
const BLACK = { r: 0, g: 0, b: 0, a: 1 };

function luminancePole(bg) {
  const brightness = (bg.r * 299 + bg.g * 587 + bg.b * 114) / 1000;
  return brightness > 127 ? BLACK : WHITE;
}

// --- Theme-block-aware token surgery ---
// The light block can sit anywhere in the file (or be absent); reads and
// writes are scoped by its actual character range, never by assumed order.

function lightRange(css) {
  const at = css.indexOf('[data-theme="light"]');
  if (at === -1) return null;
  const start = css.indexOf("{", at);
  if (start === -1) return null;
  const end = css.indexOf("}", start);
  if (end === -1) return null;
  return { start: start + 1, end };
}

function readToken(css, token, theme) {
  const range = lightRange(css);
  const pattern = new RegExp(`--${token}\\s*:\\s*([^;]+);`);
  if (theme === "light" && range) {
    const inLight = pattern.exec(css.slice(range.start, range.end));
    if (inLight) return inLight[1].trim();
  }
  // Root value: search the css with the light block masked out, so a light
  // override can never shadow the dark read (and vice versa the light read
  // above already preferred its own block).
  const masked = range ? css.slice(0, range.start) + " ".repeat(range.end - range.start) + css.slice(range.end) : css;
  const m = pattern.exec(masked);
  return m ? m[1].trim() : null;
}

function writeToken(css, token, value, theme) {
  const range = lightRange(css);
  const pattern = new RegExp(`(--${token}\\s*:\\s*)[^;]+;`);
  if (theme === "light") {
    if (range) {
      const block = css.slice(range.start, range.end);
      if (pattern.test(block)) {
        return css.slice(0, range.start) + block.replace(pattern, `$1${value};`) + css.slice(range.end);
      }
      // Token not overridden in the light block yet: ADD the override there —
      // touching the root definition would clobber the dark theme.
      return css.slice(0, range.end) + `  --${token}: ${value};\n` + css.slice(range.end);
    }
    return css.replace(pattern, `$1${value};`);
  }
  // Dark/root write: replace only outside the light block.
  if (range) {
    const head = css.slice(0, range.start);
    const block = css.slice(range.start, range.end);
    const tail = css.slice(range.end);
    if (pattern.test(head)) return head.replace(pattern, `$1${value};`) + block + tail;
    return head + block + tail.replace(pattern, `$1${value};`);
  }
  return css.replace(pattern, `$1${value};`);
}

// Contrast & Theme Enhancer: nudge each failing foreground token toward the
// pole that increases contrast against its measured background, snapping to
// the pole when mixing alone can't clear the floor — a partial repair scores
// a tie, and the evolution loop rightly rejects ties.
function enhanceContrast(css, defects, { step = 0.15 } = {}) {
  let out = css;
  for (const d of defects) {
    if (d.code !== "low_contrast" || !d.meta) continue;
    const theme = d.meta.theme === "light" ? "light" : "dark";
    const bg = parseColor(readToken(out, d.meta.bg, theme) || "");
    let fg = parseColor(readToken(out, d.meta.fg, theme) || "");
    if (!fg || !bg) continue;
    const pole = luminancePole(bg);
    for (let i = 0; i < 40 && contrastRatio(fg, bg) < d.meta.min; i++) {
      fg = mix(fg, pole, step);
    }
    if (contrastRatio(fg, bg) < d.meta.min) fg = pole;
    out = writeToken(out, d.meta.fg, toHex(fg), theme);
  }
  return out;
}

// Scale every length in a declaration's value — shorthands included
// (padding: 0.55rem 1rem scales both terms, not just the first).
function scaleLengths(value, factor) {
  return value.replace(/([\d.]+)(rem|px|em)/gi, (_all, num, unit) => `${round2(Number(num) * factor)}${unit}`);
}

function scaleTypography(css, factor) {
  return css.replace(
    /\b(font-size|line-height)\s*:\s*([^;}]+)/gi,
    (_all, prop, value) => `${prop}: ${scaleLengths(value, factor)}`
  );
}

function adjustSpacing(css, factor) {
  return css.replace(
    /\b(padding|margin|gap)\s*:\s*([^;}]+)/gi,
    (_all, prop, value) => `${prop}: ${scaleLengths(value, factor)}`
  );
}

// The repair that actually clears a small_target defect: raise explicit
// sub-44px width/height declarations to the floor (spacing scales cannot fix
// an explicit dimension).
function enforceTargetSizes(css) {
  return css.replace(/\b(width|height)\s*:\s*(\d+(?:\.\d+)?)px/gi, (all, prop, num) =>
    Number(num) < MIN_TARGET_PX ? `${prop}: ${MIN_TARGET_PX}px` : all
  );
}

// Deterministic collision resolution: move a colliding marker below the
// keep-clear region (the canonical spot for a dimension callout), re-check
// against ALL regions until stable, and clamp into the viewport when one is
// declared. A marker that cannot be placed cleanly is left where the last
// pass put it — the evaluator keeps flagging it, which is the honest outcome.
function resolveMarkerCollisions(markers = [], regions = [], viewport = null) {
  const keepClear = regions.filter((r) => r && r.keepClear);
  return markers.map((m) => {
    if (!m || !Number.isFinite(m.x) || !Number.isFinite(m.y)) return m;
    let moved = { ...m };
    for (let pass = 0; pass < 5; pass++) {
      const hit = keepClear.find(
        (region) =>
          moved.x < region.x + region.w &&
          moved.x + moved.w > region.x &&
          moved.y < region.y + region.h &&
          moved.y + moved.h > region.y
      );
      if (!hit) break;
      moved = { ...moved, y: hit.y + hit.h + 4 };
    }
    if (viewport && Number.isFinite(viewport.w) && Number.isFinite(viewport.h)) {
      moved = {
        ...moved,
        x: Math.max(0, Math.min(moved.x, viewport.w - moved.w)),
        y: Math.max(0, Math.min(moved.y, viewport.h - moved.h)),
      };
    }
    return moved;
  });
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Evolution-compatible mutate(): the defect profile picks the strategy; the
// trial number only varies the untargeted fallback nudges.
async function mutateUI(candidate, evaluation, trial) {
  const { html = "", css = "", markers, regions, viewport } = candidate || {};
  const defects = (evaluation && evaluation.defects) || [];

  if (defects.some((d) => d.code === "low_contrast")) {
    return { html, css: enhanceContrast(css, defects), markers, regions, viewport };
  }
  if (defects.some((d) => d.code === "marker_collision" || d.code === "marker_overlap" || d.code === "marker_out_of_viewport")) {
    return { html, css, markers: resolveMarkerCollisions(markers, regions, viewport), regions, viewport };
  }
  if (defects.some((d) => d.code === "small_target")) {
    return { html, css: enforceTargetSizes(css), markers, regions, viewport };
  }
  return trial % 2 === 1
    ? { html, css: scaleTypography(css, 1.05), markers, regions, viewport }
    : { html, css: adjustSpacing(css, 1.1), markers, regions, viewport };
}

module.exports = {
  mutateUI,
  enhanceContrast,
  scaleTypography,
  adjustSpacing,
  enforceTargetSizes,
  resolveMarkerCollisions,
};
