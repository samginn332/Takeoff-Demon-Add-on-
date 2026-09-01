const { test } = require("node:test");
const assert = require("node:assert/strict");

const { runMCTS, ucb1, HARD_MAX_DEPTH, HARD_MAX_EXPANSIONS, EXPLORATION_C } = require("../agent/mcts");

// --- UCB1 math ---

test("ucb1 matches the hand-computed formula and prefers unvisited children", () => {
  // X̄ = 240/4/100 = 0.6; exploration = √2 · √(ln 10 / 4)
  const child = { visits: 4, totalReward: 240 };
  const expected = 0.6 + Math.SQRT2 * Math.sqrt(Math.log(10) / 4);
  assert.ok(Math.abs(ucb1(child, 10, Math.SQRT2) - expected) < 1e-12);
  assert.equal(expected.toFixed(4), "1.6730", "hand-computed reference value");

  assert.equal(ucb1({ visits: 0, totalReward: 0 }, 10, Math.SQRT2), Infinity);
  assert.equal(EXPLORATION_C, Math.SQRT2);
});

test("ucb1 balances exploitation and exploration: a rarely-visited mediocre child can outrank a well-visited good one", () => {
  const wellVisited = { visits: 50, totalReward: 50 * 70 }; // X̄ 0.7, tiny exploration bonus
  const rarelyVisited = { visits: 1, totalReward: 40 }; // X̄ 0.4, huge exploration bonus
  const parentVisits = 51;
  assert.ok(
    ucb1(rarelyVisited, parentVisits, Math.SQRT2) > ucb1(wellVisited, parentVisits, Math.SQRT2),
    "exploration term must dominate at low visit counts"
  );
});

// --- Search behavior on a deterministic domain ---

// A small fixed tree: root -> A|B, A -> A1|A2, B -> B1. Scores make branch A,
// and specifically A1, clearly best.
const SCORES = { root: 10, A: 80, B: 20, A1: 95, A2: 60, B1: 25 };
const CHILDREN = { root: ["A", "B"], A: ["A1", "A2"], B: ["B1"], A1: [], A2: [], B1: [] };

test("search converges on the highest-scoring branch of a deterministic domain", async () => {
  const result = await runMCTS({
    root: "root",
    expand: async (state) => CHILDREN[state] || [],
    simulate: async (state) => SCORES[state] || 0,
    maxIterations: 60,
  });

  assert.equal(result.bestPath[0], "root");
  assert.equal(result.bestPath[1], "A", "the strong branch must win the robust-child policy");
  assert.ok(result.bestPath.includes("A1"), "the best leaf is on the winning path");
  assert.ok(result.bestScore > 50);
  assert.ok(result.stats.rootVisits > 0);
});

test("expansion, depth, and iteration budgets are hard-clamped in-module", async () => {
  let expandCalls = 0;
  // Infinitely wide, infinitely deep domain: every node has 10 children.
  const result = await runMCTS({
    root: "n0",
    expand: async (state, depth) => {
      expandCalls += 1;
      return Array.from({ length: 10 }, (_x, i) => `${state}.${depth}.${i}`);
    },
    simulate: async () => 50,
    maxDepth: 99,
    maxExpansions: 1000,
    maxIterations: 10000,
  });

  assert.ok(result.stats.nodesCreated <= 1 + HARD_MAX_EXPANSIONS, "node budget must clamp to the hard cap");
  assert.ok(result.stats.maxDepthReached <= HARD_MAX_DEPTH, "depth must clamp to the hard cap");
  assert.ok(result.stats.iterations <= 100, "iterations must clamp to the hard cap");
  assert.ok(expandCalls <= result.stats.nodesCreated, "each node expands at most once");
});

test("backpropagation accumulates visits and rewards from leaf to root", async () => {
  const visitsSeen = [];
  const result = await runMCTS({
    root: "root",
    expand: async (state) => (state === "root" ? ["L", "R"] : []),
    simulate: async (state) => (state === "L" ? 90 : state === "R" ? 10 : 50),
    maxIterations: 20,
    onEvent: (type, payload) => {
      if (type === "mcts_simulate") visitsSeen.push(payload);
    },
  });

  // Every simulation backpropagates exactly once to the root.
  assert.equal(result.stats.rootVisits, result.stats.iterations);
  assert.equal(visitsSeen.length, result.stats.iterations);
  // The best average must reflect the simulated values, not exceed them.
  assert.ok(result.bestScore <= 90 + 1e-9);
});

test("a root wider than the expansion budget still gets all its children visited", async () => {
  // 15 children, the best hiding at index 7: exhausting the node budget must
  // not end the search — UCB1 needs the remaining iterations to visit them.
  const result = await runMCTS({
    root: "root",
    expand: async (state) => (state === "root" ? Array.from({ length: 15 }, (_x, i) => `c${i}`) : []),
    simulate: async (state) => (state === "c7" ? 95 : state === "root" ? 10 : 20),
    maxIterations: 60,
  });
  assert.equal(result.bestPath[1], "c7", "the strong candidate must be found, not just children[0]");
  assert.ok(result.stats.iterations > 2, "the search must continue after the node budget is spent");
});

test("a never-settling simulate cannot hang the search past its deadline", async () => {
  const started = Date.now();
  const result = await runMCTS({
    root: "root",
    expand: async () => ["x"],
    simulate: () => new Promise(() => {}), // never settles
    timeoutMs: 60,
    maxIterations: 100,
  });
  assert.ok(Date.now() - started < 5000, "runMCTS must settle close to its deadline");
  assert.ok(result.stats.iterations >= 1);
});

test("no-value rejections from expand or simulate fail closed instead of aborting", async () => {
  const result = await runMCTS({
    root: "root",
    expand: async (state) => (state === "root" ? Promise.reject() : []),
    simulate: async () => Promise.reject(null),
    maxIterations: 5,
  });
  assert.equal(result.bestPath.length, 1, "an unexpandable root ends as a root-only path, not a crash");
  assert.equal(result.bestScore, 0, "unscorable states are worth 0");
});

test("the wall-clock deadline terminates a slow search deterministically", async () => {
  const result = await runMCTS({
    root: "root",
    expand: async () => ["x", "y"],
    simulate: async () => {
      await new Promise((r) => setTimeout(r, 25));
      return 50;
    },
    timeoutMs: 30,
    maxIterations: 100,
  });
  assert.ok(result.stats.iterations < 100, "the deadline must cut the run short");
  assert.ok(result.stats.iterations >= 1, "at least one iteration completes");
});

test("throwing expand or simulate fails closed instead of crashing the search", async () => {
  const result = await runMCTS({
    root: "root",
    expand: async (state) => {
      if (state === "root") return ["ok", "boom"];
      if (state === "boom") throw new Error("expand failed");
      return [];
    },
    simulate: async (state) => {
      if (state === "boom") throw new Error("simulate failed");
      return state === "ok" ? 80 : 40;
    },
    maxIterations: 30,
  });

  assert.equal(result.bestPath[1], "ok", "the healthy branch wins when the other fails closed to 0");
});
