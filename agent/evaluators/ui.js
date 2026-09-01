// Headless, Node-native UI evaluator: deterministic static analysis of
// HTML/CSS strings plus geometric checks over DECLARED annotation
// coordinates. Honest scope (no layout engine, no rendered pixels):
//   - WCAG contrast math over the CSS token palette (dark + light blocks)
//   - markup tag balance (script/style content stripped first)
//   - hardcoded colors in inline styles (design-system rule; utility inline
//     styles like display:none are legal in this codebase)
//   - ARIA basics: img alt, labeled buttons, labeled/placeholder'd inputs
//   - static interactive-target heuristic: explicit sub-44px width/height
//     declarations on button/a selectors (padding-based sizing passes)
//   - rect-math collision detection for markers/callouts vs sheet regions
//     and viewport bounds — geometry the caller supplies, not layout
// Every parser is tolerant: unparseable input scores low with explicit
// defects; the evaluator never throws on the garbage it exists to catch.
// Output shape matches agent/evolution.js evaluate(): { score, defects }.

const CONTRAST_NORMAL = 4.5;
const CONTRAST_MUTED = 3.0; // deliberately-dim roles still need the large-text floor
const MIN_TARGET_PX = 44;

const MAJOR_PENALTY = 15;
const MINOR_PENALTY = 5;

// --- Color math (WCAG 2.x relative luminance) ---

function parseColor(value) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  let m = /^#([0-9a-f]{3})$/i.exec(v);
  if (m) {
    const [r, g, b] = m[1].split("").map((c) => parseInt(c + c, 16));
    return { r, g, b, a: 1 };
  }
  m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) {
    return {
      r: parseInt(m[1].slice(0, 2), 16),
      g: parseInt(m[1].slice(2, 4), 16),
      b: parseInt(m[1].slice(4, 6), 16),
      a: 1,
    };
  }
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(v);
  if (m) {
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  }
  return null;
}

// Composite a (possibly translucent) foreground over an opaque background.
function composite(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function luminance({ r, g, b }) {
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fg, bg) {
  const solidFg = fg.a < 1 ? composite(fg, bg) : fg;
  const l1 = luminance(solidFg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

// --- CSS token extraction ---

function extractBlock(css, selectorPattern) {
  // Comments can't anchor a block, matches inside :not(...) or a declaration
  // are skipped (the selector must sit at rule position: preceded by nothing,
  // '{', '}', ';' or ','), and ALL matching blocks merge in document order so
  // later overrides win — a first-match slice would read the dark tokens out
  // of a `:root:not([data-theme="light"])` guard and silently skip the real
  // light palette.
  const src = String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");
  const re = new RegExp(selectorPattern.source, "g" + selectorPattern.flags.replace("g", ""));
  const blocks = [];
  for (let m; (m = re.exec(src)); ) {
    const prev = src.slice(0, m.index).trimEnd().slice(-1);
    if (prev && prev !== "{" && prev !== "}" && prev !== ";" && prev !== ",") continue;
    const start = src.indexOf("{", m.index);
    if (start === -1) continue;
    const end = src.indexOf("}", start);
    if (end === -1) continue;
    blocks.push(src.slice(start + 1, end));
    re.lastIndex = end;
  }
  return blocks.length ? blocks.join("\n") : null;
}

function extractTokens(block) {
  const tokens = {};
  if (!block) return tokens;
  for (const m of block.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[m[1]] = m[2].trim();
  }
  return tokens;
}

// Token pairs the design system actually renders together, with the floor
// each pairing must clear. Muted/faint roles get the large-text floor.
const TOKEN_PAIRS = [
  { fg: "text", bg: "bg", min: CONTRAST_NORMAL },
  { fg: "text", bg: "bg-panel", min: CONTRAST_NORMAL },
  { fg: "text-dim", bg: "bg-panel", min: CONTRAST_NORMAL },
  { fg: "text-muted", bg: "bg-panel", min: CONTRAST_MUTED },
  { fg: "accent-contrast", bg: "accent", min: CONTRAST_MUTED },
];

function checkPalette(tokens, themeName, defects) {
  const pageBg = parseColor(tokens.bg || "");
  for (const pair of TOKEN_PAIRS) {
    const fgRaw = tokens[pair.fg];
    const bgRaw = tokens[pair.bg];
    if (!fgRaw || !bgRaw) continue; // pair not defined in this palette — nothing to measure
    const fg = parseColor(fgRaw);
    let bg = parseColor(bgRaw);
    if (!fg || !bg) {
      defects.push({
        code: "unparseable_color",
        severity: "minor",
        message: `${themeName}: could not parse --${pair.fg} (${fgRaw}) or --${pair.bg} (${bgRaw}) for contrast checking.`,
      });
      continue;
    }
    // A translucent panel background renders over the page ground — measure
    // against the composited color, not the token's opaque base value.
    if (bg.a < 1) {
      if (pageBg && pageBg.a === 1) {
        bg = composite(bg, pageBg);
      } else {
        defects.push({
          code: "unparseable_color",
          severity: "minor",
          message: `${themeName}: --${pair.bg} is translucent with no opaque --bg to composite over — contrast unmeasurable.`,
        });
        continue;
      }
    }
    const ratio = contrastRatio(fg, bg);
    if (ratio < pair.min) {
      defects.push({
        code: "low_contrast",
        severity: "major",
        message: `${themeName}: --${pair.fg} on --${pair.bg} measures ${ratio.toFixed(2)}:1, below the ${pair.min}:1 floor.`,
        meta: { fg: pair.fg, bg: pair.bg, ratio, min: pair.min, theme: themeName },
      });
    }
  }
}

// --- Markup checks ---

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
  // common self-closing SVG children
  "path", "circle", "rect", "line", "polyline", "polygon", "ellipse", "use", "stop",
]);

function stripScriptsAndStyles(html) {
  return String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "<script></script>")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "<style></style>")
    .replace(/<!--[\s\S]*?-->/g, "");
}

function checkTagBalance(html, defects) {
  const stack = [];
  for (const m of html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)) {
    const name = m[1].toLowerCase();
    const isClose = m[0][1] === "/";
    // Only a '/' after whitespace, a quote, or nothing is a self-closing
    // slash — an unquoted attribute value ending in '/' (href=docs/) is not.
    const selfClosed = /(^|[\s"'])\/\s*$/.test(m[2]);
    if (isClose) {
      const at = stack.lastIndexOf(name);
      if (at === -1) {
        defects.push({ code: "stray_close_tag", severity: "minor", message: `Closing </${name}> with no matching open tag.` });
      } else {
        if (at !== stack.length - 1) {
          defects.push({
            code: "misnested_tag",
            severity: "minor",
            message: `</${name}> closes across ${stack.length - 1 - at} unclosed inner tag(s) (${stack.slice(at + 1).join(", ")}).`,
          });
        }
        stack.length = at;
      }
    } else if (!VOID_ELEMENTS.has(name) && !selfClosed) {
      stack.push(name);
    }
  }
  for (const name of stack) {
    defects.push({ code: "unclosed_tag", severity: "major", message: `<${name}> is never closed.` });
  }
}

function checkInlineStyles(html, defects) {
  for (const m of html.matchAll(/style\s*=\s*"([^"]*)"/gi)) {
    if (/#[0-9a-f]{3,8}\b|rgba?\(/i.test(m[1])) {
      defects.push({
        code: "inline_hardcoded_color",
        severity: "minor",
        message: `Inline style carries a hardcoded color ("${m[1].slice(0, 60)}") — colors belong to theme tokens.`,
      });
    }
  }
}

// Attribute presence tests anchor on a preceding whitespace boundary so
// data-alt / data-aria-label can never satisfy an alt / aria-label check.
function hasAttr(attrs, name) {
  return new RegExp(`(?:^|\\s)${name}\\s*=`, "i").test(attrs);
}

function checkAria(html, defects) {
  for (const m of html.matchAll(/<img\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    if (!hasAttr(m[1], "alt")) {
      defects.push({ code: "img_missing_alt", severity: "major", message: "An <img> has no alt attribute." });
    }
  }
  for (const m of html.matchAll(/<button\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/button>/gi)) {
    const attrs = m[1];
    const inner = m[2].replace(/<[^>]*>/g, "").trim();
    if (!inner && !hasAttr(attrs, "aria-label")) {
      defects.push({ code: "unlabeled_button", severity: "major", message: "A <button> has no text content and no aria-label." });
    }
  }
  const labelFor = new Set([...html.matchAll(/<label\b[^>]*\bfor\s*=\s*"([^"]+)"/gi)].map((m) => m[1]));
  for (const m of html.matchAll(/<input\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    const attrs = m[1];
    const type = (/(?:^|\s)type\s*=\s*"([^"]+)"/.exec(attrs) || [])[1] || "text";
    if (type === "hidden" || type === "submit" || type === "button") continue;
    const id = (/(?:^|\s)id\s*=\s*"([^"]+)"/.exec(attrs) || [])[1];
    const hasLabel = (id && labelFor.has(id)) || hasAttr(attrs, "aria-label") || hasAttr(attrs, "placeholder");
    // An input inside a wrapping <label> is labeled (id or not): the text
    // before this input must contain a <label> open with no close since.
    // Positional check — no candidate-controlled regex interpolation, which
    // previously allowed a crafted id to throw or trigger catastrophic
    // backtracking and silently skip every later check.
    const wrapped = /<label\b[^>]*>(?:(?!<\/label>)[\s\S])*$/.test(html.slice(0, m.index));
    if (!hasLabel && !wrapped) {
      defects.push({ code: "unlabeled_input", severity: "minor", message: `An <input${id ? ` id="${id}"` : ""}> has no label, aria-label, or placeholder.` });
    }
  }
}

// A selector targets an interactive element when a compound in it is the
// `button` or `a` ELEMENT (optionally with class/pseudo/attr suffixes) —
// `.a-set`, `[data-abc]`, or `.button-like` alone do not qualify.
function selectorTargetsInteractive(selector) {
  return selector
    .split(",")
    .some((part) =>
      part
        .trim()
        .split(/[\s>+~]+/)
        .some((compound) => /^(button|a)(?![\w-])/i.test(compound))
    );
}

// Static heuristic only: flags EXPLICIT sub-44px width/height declarations on
// interactive selectors. Padding-based sizing (this codebase's idiom) passes.
// The `[{}]` anchor lets rules directly inside @media blocks match too.
function checkTargetSizes(css, defects) {
  // Lookbehind, not a consuming group: a captured `}` would swallow the next
  // rule's anchor and silently skip every second rule.
  for (const m of String(css || "").matchAll(/(?<=^|[{}])\s*([^{}@]+)\{([^}]*)\}/g)) {
    const selector = m[1].trim();
    if (!selectorTargetsInteractive(selector)) continue;
    for (const dim of m[2].matchAll(/\b(width|height)\s*:\s*(\d+(?:\.\d+)?)px/gi)) {
      const px = Number(dim[2]);
      if (px < MIN_TARGET_PX) {
        defects.push({
          code: "small_target",
          severity: "minor",
          message: `Interactive selector "${selector.slice(0, 50)}" declares ${dim[1]}: ${px}px, under the ${MIN_TARGET_PX}px touch-target floor.`,
        });
      }
    }
  }
}

// --- Declared-geometry collision checks (annotation alignment) ---

function rectsOverlap(a, b) {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return x * y;
}

function validRect(r) {
  return r && ["x", "y", "w", "h"].every((k) => Number.isFinite(r[k])) && r.w >= 0 && r.h >= 0;
}

function checkOverlayGeometry({ markers = [], regions = [], viewport = null }, defects) {
  markers.forEach((marker, i) => {
    if (!validRect(marker)) {
      defects.push({ code: "invalid_marker", severity: "minor", message: `Marker ${i + 1} has non-finite or negative geometry.` });
      return;
    }
    if (viewport && validRect({ x: 0, y: 0, w: viewport.w, h: viewport.h })) {
      if (marker.x < 0 || marker.y < 0 || marker.x + marker.w > viewport.w || marker.y + marker.h > viewport.h) {
        defects.push({
          code: "marker_out_of_viewport",
          severity: "major",
          message: `Marker ${i + 1}${marker.label ? ` ("${marker.label}")` : ""} extends outside the ${viewport.w}x${viewport.h} viewport.`,
        });
      }
    }
    for (const region of regions) {
      if (!validRect(region)) continue;
      const overlap = rectsOverlap(marker, region);
      if (overlap > 0 && region.keepClear) {
        defects.push({
          code: "marker_collision",
          severity: "major",
          message: `Marker ${i + 1}${marker.label ? ` ("${marker.label}")` : ""} collides with keep-clear region${region.label ? ` "${region.label}"` : ""} (${Math.round(overlap)}px² overlap).`,
        });
      }
    }
    for (let j = i + 1; j < markers.length; j++) {
      const other = markers[j];
      if (!validRect(other)) continue;
      const overlap = rectsOverlap(marker, other);
      const smaller = Math.min(marker.w * marker.h, other.w * other.h);
      if (smaller > 0 && overlap / smaller > 0.25) {
        defects.push({
          code: "marker_overlap",
          severity: "minor",
          message: `Markers ${i + 1} and ${j + 1} overlap by ${Math.round((overlap / smaller) * 100)}% of the smaller marker.`,
        });
      }
    }
  });
}

// --- Entry point ---

function evaluateUI(htmlString, { css = "", markers, regions, viewport } = {}) {
  const defects = [];
  try {
    const html = stripScriptsAndStyles(htmlString);
    const styleSource = css || String(htmlString || "");

    const rootTokens = extractTokens(extractBlock(styleSource, /:root\s*/));
    if (Object.keys(rootTokens).length > 0) {
      checkPalette(rootTokens, "dark", defects);
      const lightBlock = extractBlock(styleSource, /\[data-theme="light"\]\s*/);
      if (lightBlock) {
        checkPalette({ ...rootTokens, ...extractTokens(lightBlock) }, "light", defects);
      }
    }

    checkTagBalance(html, defects);
    checkInlineStyles(html, defects);
    checkAria(html, defects);
    checkTargetSizes(styleSource, defects);
    if (markers || regions || viewport) {
      checkOverlayGeometry({ markers: markers || [], regions: regions || [], viewport }, defects);
    }
  } catch (err) {
    defects.push({
      code: "evaluator_error",
      severity: "major",
      message: `UI evaluation failed part-way (${err?.message ?? String(err)}) — treat this candidate as unverified.`,
    });
  }

  const penalty = defects.reduce(
    (sum, d) => sum + (d.severity === "major" ? MAJOR_PENALTY : MINOR_PENALTY),
    0
  );
  return { score: Math.max(0, 100 - penalty), defects };
}

module.exports = {
  evaluateUI,
  contrastRatio,
  parseColor,
  checkOverlayGeometry,
  CONTRAST_NORMAL,
  CONTRAST_MUTED,
  MIN_TARGET_PX,
};
