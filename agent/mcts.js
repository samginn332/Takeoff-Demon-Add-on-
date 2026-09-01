// Bounded Monte Carlo Tree Search over an injected domain: expand() proposes
// child states (sub-trade allocations, sheet sub-regions — whatever the
// caller models), simulate() scores a state 0-100 (typically a lib/critic
// adapter or heuristic), and the solver runs the four classical phases —
// selection (UCB1), expansion, simulation, backpropagation — under hard
// budgets that guarantee deterministic termination.
//
// Determinism by construction: no Math.random anywhere. Unvisited children
// are explored first in index order; UCB1 ties break to the lowest index.
// The "rollout" is the injected simulate() itself — for this codebase the
// cheap evaluation IS the critic pass, so a random playout would add noise,
// not information.

// Hard budget clamps, per the engine's mandate — callers cannot raise them.
const HARD_MAX_DEPTH = 4;
const HARD_MAX_EXPANSIONS = 15;
const HARD_MAX_ITERATIONS = 100;
const DEFAULT_TIMEOUT_MS = 30 * 1000;
const EXPLORATION_C = Math.SQRT2;

function normalizeScore(raw) {
  return Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : 0;
}

// UCB1 = X̄ᵢ + c·√(ln N / nᵢ), with X̄ normalized to 0..1 so the exploration
// term is on the scale the formula assumes.
function ucb1(child, parentVisits, c) {
  if (child.visits === 0) return Infinity;
  const exploitation = child.totalReward / child.visits / 100;
  const exploration = c * Math.sqrt(Math.log(parentVisits) / child.visits);
  return exploitation + exploration;
}

async function runMCTS({
  root, // initial state
  expand, // async (state, depth) => array of child states ([] = terminal)
  simulate, // async (state, depth) => score 0-100
  maxDepth = HARD_MAX_DEPTH,
  maxExpansions = HARD_MAX_EXPANSIONS,
  maxIterations = HARD_MAX_ITERATIONS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  explorationC = EXPLORATION_C,
  onEvent = () => {},
} = {}) {
  if (typeof expand !== "function" || typeof simulate !== "function") {
    throw new Error("runMCTS requires expand and simulate functions.");
  }
  const depthCap = Math.max(1, Math.min(Number(maxDepth) || HARD_MAX_DEPTH, HARD_MAX_DEPTH));
  const expansionCap = Math.max(1, Math.min(Number(maxExpansions) || HARD_MAX_EXPANSIONS, HARD_MAX_EXPANSIONS));
  const iterationCap = Math.max(1, Math.min(Number(maxIterations) || HARD_MAX_ITERATIONS, HARD_MAX_ITERATIONS));
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);

  const emit = (type, payload) => {
    try {
      onEvent(type, payload);
    } catch {}
  };

  // JS promises can't be cancelled, but the SEARCH must still settle by the
  // deadline: race each injected call against the remaining wall-clock so a
  // stalled expand/simulate becomes a fail-closed rejection instead of a
  // permanent hang. (A stalled promise may keep running in the background —
  // termination of runMCTS itself is what the contract guarantees.)
  const raceDeadline = (promise) => {
    const remaining = Math.max(0, deadline - Date.now());
    let timer;
    const cutoff = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("wall-clock deadline exceeded")), remaining);
      if (typeof timer.unref === "function") timer.unref();
    });
    return Promise.race([promise, cutoff]).finally(() => clearTimeout(timer));
  };

  const makeNode = (state, parent, depth) => ({
    state,
    parent,
    depth,
    children: null, // null = not yet expanded; [] = expanded and terminal
    visits: 0,
    totalReward: 0,
  });

  const rootNode = makeNode(root, null, 0);
  let nodesCreated = 1;
  let iterations = 0;
  let maxDepthReached = 0;
  const startedAt = Date.now();

  // The node budget bounds EXPANSION (enforced below), not the whole search:
  // ending the loop when nodes run out would leave created children forever
  // unvisited and degenerate the policy to "return the first candidate".
  while (iterations < iterationCap && Date.now() < deadline) {
    iterations += 1;

    // --- Selection: descend by UCB1 until a not-yet-expanded or terminal node.
    let node = rootNode;
    while (node.children && node.children.length > 0) {
      let bestChild = node.children[0];
      let bestValue = -Infinity;
      for (const child of node.children) {
        const value = ucb1(child, node.visits, explorationC);
        if (value > bestValue) {
          bestValue = value;
          bestChild = child;
        }
      }
      node = bestChild;
      if (bestValue === Infinity) break; // an unvisited child: simulate it before descending further
    }

    // --- Expansion: populate children once per node, within depth/node budgets.
    const budget = Math.max(0, 1 + expansionCap - nodesCreated);
    if (node.children === null && node.depth < depthCap && node.visits > 0 && budget > 0) {
      let childStates;
      try {
        childStates = await raceDeadline(expand(node.state, node.depth));
      } catch (err) {
        emit("mcts_expand_error", { depth: node.depth, reason: err?.message ?? String(err) });
        childStates = [];
      }
      const states = Array.isArray(childStates) ? childStates.slice(0, budget) : [];
      node.children = states.map((s) => makeNode(s, node, node.depth + 1));
      nodesCreated += node.children.length;
      emit("mcts_expand", { depth: node.depth, added: node.children.length, nodesCreated });
      if (node.children.length > 0) {
        node = node.children[0]; // simulate the first fresh child this iteration
      }
    }

    // --- Simulation: cheap critic/heuristic evaluation of the reached state.
    let score;
    try {
      score = normalizeScore(await raceDeadline(simulate(node.state, node.depth)));
    } catch (err) {
      emit("mcts_simulate_error", { depth: node.depth, reason: err?.message ?? String(err) });
      score = 0; // fail closed: an unscorable state is worth nothing
    }
    maxDepthReached = Math.max(maxDepthReached, node.depth);
    emit("mcts_simulate", { iteration: iterations, depth: node.depth, score });

    // --- Backpropagation: update visits and cumulative reward leaf -> root.
    for (let cursor = node; cursor !== null; cursor = cursor.parent) {
      cursor.visits += 1;
      cursor.totalReward += score;
    }
  }

  // Best path: follow the most-visited (robust) child from the root; ties
  // break to the lowest index. Robust-child is the standard final policy —
  // visit count is the statistic UCB1 actually converges.
  const bestPath = [rootNode.state];
  let cursor = rootNode;
  let leaf = rootNode;
  while (cursor.children && cursor.children.length > 0) {
    let best = cursor.children[0];
    for (const child of cursor.children) {
      if (child.visits > best.visits) best = child;
    }
    if (best.visits === 0) break;
    bestPath.push(best.state);
    cursor = best;
    leaf = best;
  }

  const result = {
    bestPath,
    bestState: leaf.state,
    bestScore: leaf.visits > 0 ? leaf.totalReward / leaf.visits : null,
    stats: {
      iterations,
      nodesCreated,
      maxDepthReached,
      elapsedMs: Date.now() - startedAt,
      rootVisits: rootNode.visits,
    },
  };
  emit("mcts_done", { ...result.stats, bestScore: result.bestScore, pathLength: bestPath.length });
  return result;
}

module.exports = { runMCTS, ucb1, HARD_MAX_DEPTH, HARD_MAX_EXPANSIONS, HARD_MAX_ITERATIONS, EXPLORATION_C };
