/**
 * Repository graph analysis algorithms.
 *
 * Project Ledger-native JavaScript implementations of deterministic graph
 * analysis patterns documented by Graphify (Apache-2.0): community detection,
 * centrality, cycle analysis, paths, graph diffs and scoped graph queries.
 * Adapted to Ledger's { nodes, edges } schema; no Python or runtime dependency.
 *
 * Reference: https://github.com/Graphify-Labs/graphify (v8).
 */
const stable = (a, b) => String(a).localeCompare(String(b));
const edgeWeight = (edge) => {
  const value = Number(edge.weight ?? 1);
  return Number.isFinite(value) && value > 0 ? value : 1;
};
const labelOf = (node) => node.name || node.value || node.title || node.path || node.id;
const confidenceRank = (edge) => ({ high: 3, EXTRACTED: 3, medium: 2, INFERRED: 2, low: 1, AMBIGUOUS: 1 }[edge.confidence] || 1);

export function buildGraphIndex(graph, options = {}) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const nodeById = new Map(nodes.filter((node) => node?.id).map((node) => [node.id, node]));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  const allowed = options.edgeKinds ? new Set(options.edgeKinds) : null;
  for (const edge of edges) {
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to) || (allowed && !allowed.has(edge.kind))) continue;
    if (options.includeLowConfidence === false && confidenceRank(edge) === 1) continue;
    outgoing.get(edge.from).push(edge);
    incoming.get(edge.to).push(edge);
  }
  for (const list of [...outgoing.values(), ...incoming.values()]) list.sort((a, b) => stable(a.to || a.from, b.to || b.from) || stable(a.kind, b.kind));
  return { nodeById, outgoing, incoming, nodes: [...nodeById.values()].sort((a, b) => stable(a.id, b.id)) };
}

/**
 * Deterministic Louvain-style local-moving modularity optimization.
 * Communities are discovered over an undirected projection while original
 * directed edges remain untouched. Resolution > 1 yields smaller clusters.
 */
export function detectGraphCommunities(graph, options = {}) {
  const resolution = Math.max(0.1, Math.min(5, Number(options.resolution) || 1));
  const maxPasses = Math.max(1, Math.min(100, Number(options.maxPasses) || 30));
  const index = buildGraphIndex(graph, options);
  const ids = index.nodes.map((node) => node.id);
  if (!ids.length) return { communities: [], assignments: {}, modularity: 0, algorithm: "ledger-louvain-local-moving", deterministic: true };
  const adjacency = new Map(ids.map((id) => [id, new Map()]));
  let totalWeight = 0;
  for (const edge of graph.edges || []) {
    if (!index.nodeById.has(edge.from) || !index.nodeById.has(edge.to)) continue;
    if (options.edgeKinds && !options.edgeKinds.includes(edge.kind)) continue;
    if (options.includeLowConfidence === false && confidenceRank(edge) === 1) continue;
    if (edge.from === edge.to) continue;
    const weight = edgeWeight(edge);
    adjacency.get(edge.from).set(edge.to, (adjacency.get(edge.from).get(edge.to) || 0) + weight);
    adjacency.get(edge.to).set(edge.from, (adjacency.get(edge.to).get(edge.from) || 0) + weight);
    totalWeight += weight;
  }
  if (totalWeight === 0) {
    const communities = ids.map((id, i) => ({ id: i, nodes: [id], label: labelOf(index.nodeById.get(id)), size: 1 }));
    return { communities, assignments: Object.fromEntries(ids.map((id, i) => [id, i])), modularity: 0, algorithm: "ledger-louvain-local-moving", deterministic: true };
  }
  const degree = new Map(ids.map((id) => [id, [...adjacency.get(id).values()].reduce((sum, value) => sum + value, 0)]));
  const m2 = 2 * totalWeight;
  const communityDegree = new Map(ids.map((id) => [id, degree.get(id)]));
  const assignments = new Map(ids.map((id, i) => [id, i]));
  const order = [...ids].sort((a, b) => degree.get(b) - degree.get(a) || stable(a, b));
  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;
    for (const nodeId of order) {
      const current = assignments.get(nodeId);
      const nodeDegree = degree.get(nodeId);
      const neighborWeights = new Map();
      for (const [neighbor, weight] of adjacency.get(nodeId)) {
        const community = assignments.get(neighbor);
        neighborWeights.set(community, (neighborWeights.get(community) || 0) + weight);
      }
      communityDegree.set(current, communityDegree.get(current) - nodeDegree);
      let best = current;
      let bestGain = (neighborWeights.get(current) || 0) - resolution * nodeDegree * (communityDegree.get(current) || 0) / m2;
      for (const candidate of [...neighborWeights.keys()].sort((a, b) => a - b)) {
        const gain = (neighborWeights.get(candidate) || 0) - resolution * nodeDegree * (communityDegree.get(candidate) || 0) / m2;
        if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && candidate < best)) {
          best = candidate;
          bestGain = gain;
        }
      }
      communityDegree.set(best, (communityDegree.get(best) || 0) + nodeDegree);
      if (best !== current && bestGain > 1e-12) {
        assignments.set(nodeId, best);
        moved = true;
      } else if (best !== current) {
        communityDegree.set(best, communityDegree.get(best) - nodeDegree);
        communityDegree.set(current, communityDegree.get(current) + nodeDegree);
      }
    }
    if (!moved) break;
  }
  const grouped = new Map();
  for (const id of ids) {
    const key = assignments.get(id);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(id);
  }
  const orderedGroups = [...grouped.values()].map((members) => members.sort(stable)).sort((a, b) => stable(a[0], b[0]));
  const normalizedAssignments = {};
  const communities = orderedGroups.map((members, id) => {
    for (const member of members) normalizedAssignments[member] = id;
    const names = members.map((member) => labelOf(index.nodeById.get(member)));
    const label = names.length <= 3 ? names.join(" · ") : names.slice(0, 3).join(" · ") + " +" + (names.length - 3);
    return { id, nodes: members, label, size: members.length };
  });
  let internal = 0;
  const totals = new Map();
  for (const id of ids) totals.set(normalizedAssignments[id], (totals.get(normalizedAssignments[id]) || 0) + degree.get(id));
  for (const [from, neighbors] of adjacency) for (const [to, weight] of neighbors) if (stable(from, to) < 0 && normalizedAssignments[from] === normalizedAssignments[to]) internal += weight;
  let modularity = 0;
  for (const community of communities) {
    const inside = [...community.nodes].reduce((sum, from) => sum + [...adjacency.get(from)].filter(([to]) => normalizedAssignments[to] === community.id).reduce((n, [, w]) => n + w, 0), 0) / m2;
    const fraction = (totals.get(community.id) || 0) / m2;
    modularity += inside - resolution * fraction * fraction;
  }
  return { communities, assignments: normalizedAssignments, modularity: Number(modularity.toFixed(8)), algorithm: "ledger-louvain-local-moving", deterministic: true, stats: { nodes: ids.length, edges: (graph.edges || []).length, weightedEdges: totalWeight } };
}

export function analyzeGraphMetrics(graph, options = {}) {
  const index = buildGraphIndex(graph, options);
  const n = index.nodes.length || 1;
  const degree = new Map(index.nodes.map((node) => [node.id, (index.outgoing.get(node.id).length + index.incoming.get(node.id).length)]));
  let rank = new Map(index.nodes.map((node) => [node.id, 1 / n]));
  const damping = 0.85;
  for (let iteration = 0; iteration < 40; iteration++) {
    const next = new Map(index.nodes.map((node) => [node.id, (1 - damping) / n]));
    let dangling = 0;
    for (const node of index.nodes) {
      const links = index.outgoing.get(node.id);
      if (!links.length) { dangling += rank.get(node.id); continue; }
      const share = damping * rank.get(node.id) / links.length;
      for (const edge of links) next.set(edge.to, next.get(edge.to) + share);
    }
    const extra = damping * dangling / n;
    for (const id of next.keys()) next.set(id, next.get(id) + extra);
    rank = next;
  }
  const metrics = index.nodes.map((node) => ({
    id: node.id, label: labelOf(node), kind: node.kind || "unknown",
    inDegree: index.incoming.get(node.id).length, outDegree: index.outgoing.get(node.id).length,
    degree: degree.get(node.id), degreeCentrality: Number((degree.get(node.id) / Math.max(1, 2 * (n - 1))).toFixed(6)),
    pageRank: Number(rank.get(node.id).toFixed(8)), file: node.file || null,
  }));
  return { metrics: metrics.sort((a, b) => b.pageRank - a.pageRank || b.degree - a.degree || stable(a.id, b.id)), hubs: [...metrics].sort((a, b) => b.degree - a.degree || stable(a.id, b.id)).slice(0, options.limit || 20), algorithm: "degree-centrality+pagerank", deterministic: true };
}

export function findGraphImportCycles(graph, options = {}) {
  const index = buildGraphIndex(graph, { ...options, edgeKinds: options.edgeKinds || ["IMPORTS"] });
  const adjacency = new Map(index.nodes.map((node) => [node.id, index.outgoing.get(node.id).map((edge) => edge.to).sort(stable)]));
  const reverse = new Map(index.nodes.map((node) => [node.id, []]));
  for (const [from, targets] of adjacency) for (const target of targets) reverse.get(target)?.push(from);
  for (const list of reverse.values()) list.sort(stable);
  const visited = new Set();
  const finishOrder = [];
  for (const root of adjacency.keys()) {
    if (visited.has(root)) continue;
    visited.add(root);
    const stack = [[root, 0]];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const neighbors = adjacency.get(frame[0]) || [];
      if (frame[1] < neighbors.length) {
        const next = neighbors[frame[1]++];
        if (!visited.has(next)) { visited.add(next); stack.push([next, 0]); }
      } else {
        finishOrder.push(frame[0]);
        stack.pop();
      }
    }
  }
  visited.clear();
  const components = [];
  for (let cursor = finishOrder.length - 1; cursor >= 0; cursor--) {
    const root = finishOrder[cursor];
    if (visited.has(root)) continue;
    const members = [];
    const stack = [root];
    visited.add(root);
    while (stack.length) {
      const current = stack.pop();
      members.push(current);
      for (const next of reverse.get(current) || []) if (!visited.has(next)) { visited.add(next); stack.push(next); }
    }
    if (members.length > 1 || (adjacency.get(root) || []).includes(root)) components.push(members.sort(stable));
  }
  return components.sort((a, b) => stable(a[0], b[0])).map((members) => ({
    nodes: members,
    files: [...new Set(members.map((id) => index.nodeById.get(id)?.path || index.nodeById.get(id)?.file).filter(Boolean))].sort(stable),
    size: members.length,
  }));
}
export function findGraphPath(graph, from, to, options = {}) {
  const index = buildGraphIndex(graph, options);
  const resolve = (value) => index.nodeById.has(value) ? [value] : index.nodes.filter((node) => labelOf(node).toLowerCase() === String(value).toLowerCase()).map((node) => node.id);
  const fromMatches = resolve(from), toMatches = resolve(to);
  if (fromMatches.length > 1 || toMatches.length > 1) return { found: false, ambiguous: true, path: [], candidates: [...new Set([...fromMatches, ...toMatches])].slice(0, 20) };
  if (!fromMatches.length || !toMatches.length) return { found: false, path: [], reason: "source_or_target_missing" };
  from = fromMatches[0];
  to = toMatches[0];
  const queue = [from], previous = new Map([[from, null]]);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const current = queue[cursor];
    if (current === to) break;
    for (const edge of index.outgoing.get(current) || []) {
      if (previous.has(edge.to)) continue;
      previous.set(edge.to, { id: current, edge });
      queue.push(edge.to);
    }
    if (queue.length > (options.maxNodes || 10000)) return { found: false, path: [], truncated: true, reason: "node_limit" };
  }
  if (!previous.has(to)) return { found: false, path: [], reason: "no_path" };
  const steps = [];
  let current = to;
  while (current !== from) {
    const item = previous.get(current);
    steps.push({ from: item.id, to: current, kind: item.edge.kind, confidence: item.edge.confidence, evidence: item.edge.evidence });
    current = item.id;
  }
  steps.reverse();
  return { found: true, from, to, hops: steps.length, path: [from, ...steps.map((step) => step.to)], steps, confidence: steps.length ? Math.min(...steps.map((step) => confidenceRank(step))) : 3 };
}

export function explainGraphNode(graph, target, options = {}) {
  const index = buildGraphIndex(graph, options);
  const exact = index.nodeById.get(target);
  const matches = exact ? [exact] : index.nodes.filter((item) => labelOf(item).toLowerCase() === String(target).toLowerCase());
  if (!matches.length) return { found: false, target };
  if (matches.length > 1) return { found: false, ambiguous: true, target, candidates: matches.slice(0, 20).map((item) => ({ id: item.id, label: labelOf(item), kind: item.kind, file: item.file || item.path || null })) };
  const node = matches[0];
  const outgoing = index.outgoing.get(node.id) || [], incoming = index.incoming.get(node.id) || [];
  const describe = (edge, direction) => {
    const otherId = direction === "outgoing" ? edge.to : edge.from;
    const other = index.nodeById.get(otherId);
    return { direction, relation: edge.kind, node: otherId, label: other ? labelOf(other) : otherId, confidence: edge.confidence, evidence: edge.evidence };
  };
  return { found: true, node, connections: [...outgoing.map((edge) => describe(edge, "outgoing")), ...incoming.map((edge) => describe(edge, "incoming"))].sort((a, b) => stable(a.relation, b.relation) || stable(a.label, b.label)), degree: outgoing.length + incoming.length, freshness: graph.summary?.stale ? "stale" : "indexed_snapshot" };
}

export function queryCodeGraph(graph, query, options = {}) {
  const terms = String(query || "").toLowerCase().split(/[^a-z0-9_./-]+/).filter((term) => term.length > 1).slice(0, 20);
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
  const index = buildGraphIndex(graph, options);
  const matches = index.nodes.map((node) => {
    const haystack = [labelOf(node), node.kind, node.file, node.path, node.details?.description].filter(Boolean).join(" ").toLowerCase();
    const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? (labelOf(node).toLowerCase().includes(term) ? 3 : 1) : 0), 0);
    return { node, score };
  }).filter((item) => item.score > 0).sort((a, b) => b.score - a.score || stable(a.node.id, b.node.id));
  const scored = matches.slice(0, limit);
  const ids = new Set(scored.map((item) => item.node.id));
  const edges = (graph.edges || []).filter((edge) => ids.has(edge.from) && ids.has(edge.to));
  return { query: String(query || ""), terms, nodes: scored.map(({ node, score }) => ({ ...node, relevance: score })), edges, truncated: matches.length > limit, evidenceOnly: true };
}

export function findCrossCommunityConnections(graph, communityReport = null, options = {}) {
  const partition = communityReport || detectGraphCommunities(graph, options);
  const assignments = partition.assignments || {};
  const index = buildGraphIndex(graph, options);
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 30));
  const links = [];
  for (const edge of graph.edges || []) {
    const leftCommunity = assignments[edge.from];
    const rightCommunity = assignments[edge.to];
    if (leftCommunity === undefined || rightCommunity === undefined || leftCommunity === rightCommunity) continue;
    const left = index.nodeById.get(edge.from), right = index.nodeById.get(edge.to);
    if (!left || !right) continue;
    links.push({
      from: edge.from, fromLabel: labelOf(left), fromCommunity: leftCommunity,
      to: edge.to, toLabel: labelOf(right), toCommunity: rightCommunity,
      relation: edge.kind, confidence: edge.confidence, evidence: edge.evidence,
      strength: Number((edgeWeight(edge) * confidenceRank(edge)).toFixed(4)),
    });
  }
  links.sort((a, b) => b.strength - a.strength || stable(a.from, b.from) || stable(a.to, b.to));
  return { connections: links.slice(0, limit), total: links.length, truncated: links.length > limit, evidenceBacked: true };
}

export function diffCodeGraphs(before, after) {
  const oldNodes = new Map((before?.nodes || []).map((node) => [node.id, node]));
  const newNodes = new Map((after?.nodes || []).map((node) => [node.id, node]));
  const oldEdges = new Map((before?.edges || []).map((edge) => [edge.id, edge]));
  const newEdges = new Map((after?.edges || []).map((edge) => [edge.id, edge]));
  const changed = (left, right) => [...right.keys()].filter((id) => left.has(id) && JSON.stringify(left.get(id)) !== JSON.stringify(right.get(id)));
  return {
    addedNodes: [...newNodes.keys()].filter((id) => !oldNodes.has(id)).sort(stable).map((id) => newNodes.get(id)),
    removedNodes: [...oldNodes.keys()].filter((id) => !newNodes.has(id)).sort(stable).map((id) => oldNodes.get(id)),
    changedNodes: changed(oldNodes, newNodes).sort(stable).map((id) => newNodes.get(id)),
    addedEdges: [...newEdges.keys()].filter((id) => !oldEdges.has(id)).sort(stable).map((id) => newEdges.get(id)),
    removedEdges: [...oldEdges.keys()].filter((id) => !newEdges.has(id)).sort(stable).map((id) => oldEdges.get(id)),
    changedEdges: changed(oldEdges, newEdges).sort(stable).map((id) => newEdges.get(id)),
  };
}

export function exportGraphMermaid(graph, options = {}) {
  const index = buildGraphIndex(graph, options);
  const limit = Math.max(1, Math.min(500, Number(options.maxNodes) || 150));
  const nodes = index.nodes.slice(0, limit);
  const ids = new Set(nodes.map((node) => node.id));
  const safe = (value) => String(value).replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 60) || "node";
  const quote = (value) => String(value).replace(/["\\]/g, "\\$&").replace(/[\r\n]/g, " ");
  const lines = ["flowchart LR"];
  for (const node of nodes) lines.push(`  ${safe(node.id)}["${quote(labelOf(node))}"]`);
  for (const edge of graph.edges || []) if (ids.has(edge.from) && ids.has(edge.to)) lines.push(`  ${safe(edge.from)} -->|${quote(edge.kind)}| ${safe(edge.to)}`);
  return lines.join("\n");
}


