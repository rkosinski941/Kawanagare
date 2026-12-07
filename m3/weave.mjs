/**
 * Line-record weave.
 *
 * Every line stores both anchors. A replacement occupies the replaced line's
 * slot. An insert stays in the gap between its resolved `after` and `before`
 * even when one boundary line has been replaced. Contested lines in one gap
 * are shown in `order_key` order; that order is display only.
 *
 * Pulled lines with no replacement stay in the order graph as tombstones so
 * neighbors keep their places, then drop out of the visible text.
 */

import { cmpCodeUnit, cmpLine, cmpOrderKey, lineVisible, orderKeyOf } from './model.mjs';

export const START = 'START';
export const END = 'END';

/**
 * Parse a mint-v1 line id `L:<move>:<n>` (D-M1-04, D-M1-24). The last `:`
 * separates a non-negative integer `n` (no leading zeros except `0` itself).
 * The move id may contain `:`. Returns `{move, n}` or null. Inverse of
 * `mintLineId` in mint.mjs.
 */
export function parseMintLineId(id) {
  if (typeof id !== 'string' || !id.startsWith('L:')) return null;
  const last = id.lastIndexOf(':');
  if (last <= 2) return null;
  const move = id.slice(2, last);
  const n = id.slice(last + 1);
  if (!move || !/^(0|[1-9][0-9]*)$/.test(n)) return null;
  return { move, n: Number(n) };
}

/**
 * @returns {{byNode: Map<string, {lines: object[], bytes: string}>, snags: object[], choices: Map<string, object[]>}}
 */
export function weaveFiles(idx, scripts, moveList, activeRes, redactions) {
  const onSet = new Set(moveList);
  const visible = [];
  for (const line of Object.values(idx.lines)) {
    if (lineVisible(line, onSet, activeRes, idx, scripts)) visible.push(line);
  }

  const replacers = new Map();
  for (const line of visible) {
    if (!line.replaces) continue;
    if (!replacers.has(line.replaces)) replacers.set(line.replaces, []);
    replacers.get(line.replaces).push(line);
  }
  for (const group of replacers.values()) group.sort((a, b) => cmpLine(scripts, a, b));

  // Slot owners for ordering (D-M1-08, G-55). A replacement occupies the slot of the
  // line it replaces (spec 2 rule 3). When that line is itself a replacement that is no
  // longer visible, the slot is the older line's slot too: walk the `replaces` chain up
  // through lines that are not visible and stop at the first visible one. Ordering and
  // tombstones use these owners; kind 3 and kind 5 read them; kind 1 repeats the walk (D-M1-18).
  const visibleIds = new Set(visible.map((v) => v.id));
  // A chain link counts only while its maker is on and live in this set (D-M1-15): a
  // replacement of a line from a pulled or dormant move occupies that line's slot, but
  // the walk does not climb past it to an older line.
  const linkLive = (ref) => {
    const up = idx.lines[ref];
    return !!up && onSet.has(up.addedBy) && effectsCount(scripts, up.addedBy, activeRes);
  };
  const slots = new Map();
  for (const line of visible) {
    let ref = line.replaces;
    const walked = new Set();
    while (ref && !walked.has(ref)) {
      walked.add(ref);
      if (!slots.has(ref)) slots.set(ref, []);
      slots.get(ref).push(line);
      if (visibleIds.has(ref) || !linkLive(ref)) break;
      ref = idx.lines[ref].replaces;
    }
  }

  const tombCandidates = [];
  for (const line of Object.values(idx.lines)) {
    if (visibleIds.has(line.id)) continue;
    if (!onSet.has(line.addedBy)) continue;
    const maker = scripts[line.addedBy];
    if (!maker || (maker.resolves && !activeRes.has(maker.id))) continue;
    if (slots.has(line.id) && slots.get(line.id).length) continue;
    const offs = idx.lineOffBy[line.id] || [];
    const switched = offs.some((moveId) => onSet.has(moveId) && effectsCount(scripts, moveId, activeRes));
    if (switched) tombCandidates.push(line);
  }

  // A switched-off replacement whose slot has no visible owner keeps that slot as the
  // tombstone (D-M1-08): the lines it replaced, directly or through other switched-off
  // replacements, do not become separate tombstones.
  const tombWalk = new Map();
  const occupied = new Set();
  for (const line of tombCandidates) {
    const refs = [];
    let ref = line.replaces;
    const walked = new Set();
    while (ref && !walked.has(ref) && !visibleIds.has(ref) && !slots.has(ref)) {
      walked.add(ref);
      refs.push(ref);
      occupied.add(ref);
      if (!linkLive(ref)) break;
      ref = idx.lines[ref].replaces;
    }
    if (refs.length) tombWalk.set(line, refs);
  }
  const tombstones = tombCandidates.filter((line) => !occupied.has(line.id));
  for (const [line, refs] of tombWalk) {
    if (occupied.has(line.id)) continue;
    for (const ref of refs) {
      if (!slots.has(ref)) slots.set(ref, []);
      slots.get(ref).push(line);
    }
  }
  for (const group of slots.values()) group.sort((a, b) => cmpLine(scripts, a, b));

  const byNodeIds = new Map();
  for (const line of visible) {
    if (!byNodeIds.has(line.node)) byNodeIds.set(line.node, []);
    byNodeIds.get(line.node).push(line);
  }

  const byNode = new Map();
  for (const [node, lines] of byNodeIds) {
    const nodeTombs = tombstones.filter((t) => t.node === node);
    const ordered = orderVisible(idx, scripts, lines, nodeTombs, slots, linkLive);
    const bytes = ordered.map((line) => shownBytes(line, redactions)).join('');
    byNode.set(node, { lines: ordered, bytes, lineIds: ordered.map((line) => line.id) });
  }

  const snags = lineSnags(idx, scripts, moveList, activeRes, visible, replacers, slots, linkLive);
  return { byNode, snags };
}

function effectsCount(scripts, moveId, activeRes) {
  const sc = scripts[moveId];
  if (!sc) return false;
  if (sc.resolves && !activeRes.has(moveId)) return false;
  return true;
}

function shownBytes(line, redactions) {
  if (redactions && redactions.has(line.id)) return redactions.get(line.id);
  return line.bytes;
}

export function orderVisible(idx, scripts, visibleLines, tombstones, replacers, linkLive = () => true) {
  const visibleById = new Map(visibleLines.map((line) => [line.id, line]));
  const tombById = new Map(tombstones.map((line) => [line.id, line]));
  const nodes = new Map();
  nodes.set(START, { id: START, sentinel: true });
  nodes.set(END, { id: END, sentinel: true });
  for (const line of visibleLines) nodes.set(line.id, line);
  for (const line of tombstones) nodes.set(line.id, line);

  const succs = new Map();
  const indeg = new Map();
  for (const id of nodes.keys()) {
    succs.set(id, new Set());
    indeg.set(id, 0);
  }

  function edge(from, to) {
    if (!from || !to || from === to) return;
    if (!nodes.has(from) || !nodes.has(to)) return;
    const set = succs.get(from);
    if (set.has(to)) return;
    set.add(to);
    indeg.set(to, indeg.get(to) + 1);
  }

  function resolve(ref) {
    if (!ref || ref === START) return [START];
    if (ref === END) return [END];
    if (visibleById.has(ref)) return [ref];
    if (tombById.has(ref)) return [ref];
    const reps = replacers.get(ref);
    if (reps && reps.length) return reps.map((line) => line.id);
    return [];
  }

  function anchorsFor(line) {
    // A replacement takes the slot of the line it replaces; for a chain of
    // replacements that is the slot of the first line in the chain (D-M1-08).
    let orig = null;
    let ref = line.replaces;
    const walked = new Set();
    while (ref && idx.lines[ref] && !walked.has(ref)) {
      walked.add(ref);
      orig = idx.lines[ref];
      if (!linkLive(ref)) break;
      ref = orig.replaces;
    }
    if (orig) return { after: orig.after, before: orig.before };
    return { after: line.after, before: line.before };
  }

  for (const line of [...visibleLines, ...tombstones]) {
    const { after, before } = anchorsFor(line);
    for (const left of resolve(after)) edge(left, line.id);
    for (const right of resolve(before)) edge(line.id, right);
  }

  for (const group of replacers.values()) {
    for (let i = 1; i < group.length; i++) edge(group[i - 1].id, group[i].id);
  }

  const sameGap = new Map();
  for (const line of visibleLines) {
    if (line.replaces) continue;
    const key = `${line.addedBy}\0${line.after}\0${line.before}`;
    if (!sameGap.has(key)) sameGap.set(key, []);
    sameGap.get(key).push(line);
  }
  for (const group of sameGap.values()) {
    group.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    for (let i = 1; i < group.length; i++) edge(group[i - 1].id, group[i].id);
  }

  const ready = [];
  for (const [id, degree] of indeg) if (degree === 0) ready.push(id);
  ready.sort((a, b) => cmpNode(scripts, nodes, a, b));

  const orderedIds = [];
  const seen = new Set();
  while (ready.length) {
    const id = ready.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    orderedIds.push(id);
    for (const next of succs.get(id)) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) {
        ready.push(next);
        ready.sort((a, b) => cmpNode(scripts, nodes, a, b));
      }
    }
  }

  if (orderedIds.length < nodes.size) {
    const rest = [...nodes.keys()].filter((id) => !seen.has(id));
    rest.sort((a, b) => cmpNode(scripts, nodes, a, b));
    orderedIds.push(...rest);
  }

  return orderedIds.filter((id) => visibleById.has(id)).map((id) => visibleById.get(id));
}

function cmpNode(scripts, nodes, a, b) {
  if (a === START && b !== START) return -1;
  if (b === START && a !== START) return 1;
  if (a === END && b !== END) return 1;
  if (b === END && a !== END) return -1;
  return cmpLine(scripts, nodes.get(a), nodes.get(b));
}

function lineSnags(idx, scripts, moveList, activeRes, visible, replacers, slots, linkLive = () => true) {
  const onSet = new Set(moveList);
  const visibleIds = new Set(visible.map((v) => v.id));
  const snags = [];
  const waitingMoves = moveList.filter((id) => {
    const sc = scripts[id];
    return !sc || sc.signature === 'bad';
  });

  const liveOff = (lineId) => (idx.lineOffBy[lineId] || []).filter((moveId) => onSet.has(moveId) && effectsCount(scripts, moveId, activeRes));
  const replacedBy = new Map();
  for (const line of Object.values(idx.lines)) {
    if (!line.replaces || !onSet.has(line.addedBy) || !effectsCount(scripts, line.addedBy, activeRes)) continue;
    if (!replacedBy.has(line.replaces)) replacedBy.set(line.replaces, []);
    replacedBy.get(line.replaces).push(line.id);
  }
  // `saw` as the snag rules read it. A move with no `saw` saw nothing (G-60). For kind 1
  // (D-M1-17) an active resolution also counts as having seen its `inputs`.
  const sawOf = (moveId) => scripts[moveId]?.saw || [];
  const sawForSlot = (moveId) => {
    const sc = scripts[moveId];
    const inputs = sc?.resolves && activeRes.has(moveId) ? sc.resolves.inputs || [] : [];
    return [...sawOf(moveId), ...inputs];
  };
  const bySideOrder = (a, b) => cmpOrderKey(orderKeyOf(scripts, a), orderKeyOf(scripts, b)) || cmpCodeUnit(a, b);
  const byScriptOrder = (a, b) => (a.seq || 0) - (b.seq || 0) || cmpCodeUnit(a.id, b.id);
  const seenEither = (a, b) => sawForSlot(a).includes(b) || sawForSlot(b).includes(a);
  // A deleter is settled at a slot (D-M1-21) while an active resolution lists it in
  // `resolves.inputs` and lists the slot in `resolves.contested`. A later edit of the
  // resolution's line (a mint-v1 `saw` that cannot list a pure deleter, G-63) does not bring
  // the settled delete-vs-modify kind 1 back. A deleter the resolution did not list is not settled.
  const settledAt = new Map();
  for (const moveId of moveList) {
    const sc = scripts[moveId];
    if (!sc?.resolves || !activeRes.has(moveId)) continue;
    for (const slot of sc.resolves.contested || []) {
      if (!settledAt.has(slot)) settledAt.set(slot, new Set());
      for (const input of sc.resolves.inputs || []) settledAt.get(slot).add(input);
    }
  }
  const settled = (moveId, slot) => !!settledAt.get(slot)?.has(moveId);

  // Kind 1 follows replacement chains (D-M1-18). Each visible replacement owns every slot
  // up its `replaces` chain (spec 2 rule 3; same walk as the D-M1-08 slot map, ended by
  // D-M1-15). `via` is the link the owner reached the slot through (the owner itself when
  // it replaces the slot directly). Two owners from different moves that reach one slot
  // through different links put two replacements in it: kind 1 at that slot. Owners that
  // share a link meet lower in the chain and are reported there, once.
  const slotEntries = new Map();
  const directOrder = [];
  for (const line of visible) {
    if (!line.replaces) continue;
    let ref = line.replaces;
    let via = line.id;
    const walked = new Set();
    while (ref && !walked.has(ref)) {
      walked.add(ref);
      if (!slotEntries.has(ref)) slotEntries.set(ref, []);
      slotEntries.get(ref).push({ line, via });
      if (via === line.id && !directOrder.includes(ref)) directOrder.push(ref);
      if (visibleIds.has(ref) || !linkLive(ref) || !idx.lines[ref]) break;
      via = ref;
      ref = idx.lines[ref].replaces;
    }
  }
  const slotOrder = [...directOrder, ...[...slotEntries.keys()].filter((ref) => !directOrder.includes(ref))];
  for (const slot of slotOrder) {
    const entries = slotEntries.get(slot);
    const replacedTwice = entries.some((a) => entries.some((b) => a.via !== b.via && a.line.addedBy !== b.line.addedBy));
    // Delete vs modify (D-M1-17, G-61): an on-move that switches the slot's line off with
    // no replacement of its own, while a visible replacement holds the slot, contests the
    // slot with each owner's move unless either move's `saw` lists the other.
    const replacing = new Set((replacedBy.get(slot) || []).map((id) => idx.lines[id].addedBy));
    const deleters = liveOff(slot).filter((moveId) => !replacing.has(moveId) && !settled(moveId, slot) && entries.some((entry) => entry.line.addedBy !== moveId && !seenEither(moveId, entry.line.addedBy)));
    if (!replacedTwice && !deleters.length) continue;
    const owners = entries.map((entry) => entry.line);
    const byMove = new Map();
    for (const line of owners) {
      if (!byMove.has(line.addedBy)) byMove.set(line.addedBy, []);
      byMove.get(line.addedBy).push(line);
    }
    for (const moveId of deleters) if (!byMove.has(moveId)) byMove.set(moveId, []);
    // Report order (D-M1-23, spec 4.3): `sides` by order_key then move id, each side's lines in
    // script order, `lines` following `sides`, `moves` by move id.
    const sideMoves = [...byMove.keys()].sort(bySideOrder);
    const sides = sideMoves.map((moveId) => {
      const group = byMove.get(moveId).slice().sort(byScriptOrder);
      return { move: moveId, lines: group.map((line) => line.id), bytes: group.map((line) => line.bytes).join('') };
    });
    const moves = sideMoves.slice().sort(cmpCodeUnit);
    // `detail` text names moves in side (display) order, as before D-M1-23.
    const ownerMoves = sideMoves.filter((moveId) => byMove.get(moveId).length);
    snags.push({
      kind: 1,
      code: 'same_slot',
      // A deleter side (lines []) is never twin (spec 4.2), even beside an empty replacement (L1).
      twin: sides.every((side) => side.lines.length > 0 && side.bytes === sides[0].bytes),
      spot: slot,
      node: owners[0].node,
      moves,
      lines: sides.flatMap((side) => side.lines),
      sides,
      choices: dormantChoices(scripts, moveList, activeRes, slot),
      detail: deleters.length
        ? `line ${slot} replaced by ${ownerMoves.join(', ')}; switched off without replacement by ${deleters.slice().sort().join(', ')}`
        : `line ${slot} replaced by ${sideMoves.join(', ')}`,
    });
  }

  const gaps = new Map();
  for (const line of visible) {
    if (line.replaces) continue;
    const key = `${line.node}\0${line.after}\0${line.before}`;
    if (!gaps.has(key)) gaps.set(key, []);
    gaps.get(key).push(line);
  }
  for (const [key, lines] of gaps) {
    const byMove = new Map();
    for (const line of lines) {
      if (!byMove.has(line.addedBy)) byMove.set(line.addedBy, []);
      byMove.get(line.addedBy).push(line);
    }
    if (byMove.size < 2) continue;
    const [, after, before] = key.split('\0');
    const runs = [...byMove.keys()].sort(bySideOrder).map((moveId) => {
      const group = byMove.get(moveId).slice().sort(byScriptOrder);
      return { move: moveId, lines: group.map((line) => line.id), bytes: group.map((line) => line.bytes).join(''), count: group.length };
    });
    const moves = runs.map((run) => run.move).sort(cmpCodeUnit);
    const identical = runs.every((run) => run.bytes === runs[0].bytes);
    const common = runs.every((run) => run.count === 1 && isCommonLine(run.bytes));
    snags.push({
      kind: 2,
      code: 'same_gap',
      twin: identical && !common,
      spot: `${after}|${before}`,
      node: lines[0].node,
      moves,
      lines: runs.flatMap((run) => run.lines),
      sides: runs,
      after,
      before,
      detail: `same gap ${after} | ${before}`,
    });
  }

  // Kind 3 follows replacement chains (D-M1-13, G-56): the replacements of an `after`
  // anchor are the visible owners of its slot, direct or through switched-off links.
  const slotOwners = (id) => (slots.get(id) || []).filter((owner) => visibleIds.has(owner.id));
  const slotEmptiers = (anchor) => {
    const moves = [];
    const walked = new Set();
    const todo = [anchor];
    while (todo.length) {
      const id = todo.shift();
      if (walked.has(id)) continue;
      walked.add(id);
      for (const moveId of liveOff(id)) if (!moves.includes(moveId)) moves.push(moveId);
      for (const next of replacedBy.get(id) || []) todo.push(next);
    }
    return moves;
  };
  const kind3 = new Map();
  for (const line of visible) {
    if (line.replaces) continue;
    if (!line.after || line.after === START) continue;
    const reps = slotOwners(line.after);
    if (!reps.length) continue;
    const anchorLine = idx.lines[line.after];
    // The original successor minted with the anchor is the next line of that
    // move, not a later insert. Ordering slides it past the replacement.
    if (anchorLine && anchorLine.addedBy === line.addedBy) continue;
    const saw = new Set(scripts[line.addedBy]?.saw || []);
    // Saw exemption (D-M1-12): a replacing move whose `saw` lists the inserting move made
    // the replacement with the insert in view; that is a sequential edit, not kind 3.
    const unseen = reps.filter((rep) => rep.addedBy !== line.addedBy && !saw.has(rep.addedBy) && !(scripts[rep.addedBy]?.saw || []).includes(line.addedBy));
    if (!unseen.length) continue;
    if (!kind3.has(line.after)) kind3.set(line.after, []);
    kind3.get(line.after).push(line);
  }
  for (const [anchor, lines] of kind3) {
    const reps = slotOwners(anchor);
    snags.push({
      kind: 3,
      code: 'insert_beside_replaced',
      twin: false,
      spot: anchor,
      node: lines[0].node,
      moves: unique([...lines.map((line) => line.addedBy), ...reps.map((line) => line.addedBy)]).sort(cmpCodeUnit),
      lines: lines.slice().sort((a, b) => cmpLine(scripts, a, b)).map((line) => line.id),
      detail: `insert after ${anchor}, which is replaced`,
    });
  }

  const reportedLost = new Set();
  for (const line of visible) {
    for (const anchor of [line.after, line.before, line.replaces]) {
      if (!anchor || anchor === START || anchor === END) continue;
      const target = idx.lines[anchor];
      // Kind 5 same-move exemption (D-K5-01): a line minted in the same move as its
      // `after`/`before` anchor is that anchor's original neighbour, not a later insert.
      // When the anchor is switched off with no replacement (a pure deletion), the anchor
      // stays in the order graph as a tombstone and the neighbour keeps its place, so
      // nothing is lost. Same rule as the kind 3 skip above. `replaces` is not exempt.
      if (target && anchor !== line.replaces && target.addedBy === line.addedBy) continue;
      if (!target) {
        // D-M1-24 (G-64): only a mint-v1 id whose named move is waiting
        // suppresses kind 4. Any other unknown anchor is kind 4 immediately.
        const parsed = parseMintLineId(anchor);
        const awaitsMaker = parsed && waitingMoves.includes(parsed.move);
        if (!awaitsMaker) {
          snags.push({
            kind: 4,
            code: 'missing_need',
            twin: false,
            spot: anchor,
            node: line.node,
            moves: [line.addedBy],
            lines: [line.id],
            need: null,
            detail: `anchor ${anchor} is not in any script`,
          });
        }
        continue;
      }
      if (!onSet.has(target.addedBy)) {
        snags.push({
          kind: 4,
          code: 'missing_need',
          twin: false,
          spot: anchor,
          node: line.node,
          moves: [line.addedBy, target.addedBy],
          lines: [line.id],
          need: target.addedBy,
          detail: `line ${line.id} needs move ${target.addedBy} (anchor ${anchor})`,
        });
        continue;
      }
      const targetVisible = visible.some((v) => v.id === anchor);
      // Chain-aware (D-M1-12, G-56): a slot held by a visible replacement through a
      // `replaces` chain (spec 2 rule 3) is replaced, not lost.
      const replaced = (slots.get(anchor) || []).some((l) => visibleIds.has(l.id));
      if (!targetVisible && !replaced && !reportedLost.has(`${line.id}:${anchor}`)) {
        reportedLost.add(`${line.id}:${anchor}`);
        // The moves that emptied the slot (D-M1-16): those that switch the anchor off, plus
        // those that switch off any live replacement of it, up the chain. The saw exemption
        // (D-M1-12) needs every one of them to have seen the anchored line's move.
        const offs = slotEmptiers(anchor);
        // Saw exemption (D-M1-12): every switching-off move saw the anchored line's move.
        if (offs.length && offs.every((moveId) => (scripts[moveId]?.saw || []).includes(line.addedBy))) continue;
        snags.push({
          kind: 5,
          code: 'anchor_lost',
          twin: false,
          spot: anchor,
          node: line.node,
          moves: unique([line.addedBy, ...offs]),
          lines: [line.id],
          detail: `anchor ${anchor} was switched off without a replacement`,
        });
      }
    }
  }

  for (const [lineId, offs] of Object.entries(idx.lineOffBy)) {
    const target = idx.lines[lineId];
    if (!target) {
      // D-M1-26 (proposed, G5): a switch-off of an id that is not in any known script follows
      // the D-M1-24 unknown-anchor rule. A mint-v1 id whose named move is waiting raises no
      // kind 4 (the waiting notice stands); every other unknown id is kind 4, `need` null.
      const parsed = parseMintLineId(lineId);
      if (parsed && waitingMoves.includes(parsed.move)) continue;
      for (const moveId of offs) {
        if (!onSet.has(moveId) || !effectsCount(scripts, moveId, activeRes)) continue;
        snags.push({
          kind: 4,
          code: 'missing_need',
          twin: false,
          spot: lineId,
          node: null,
          moves: [moveId],
          lines: [lineId],
          need: null,
          detail: `move ${moveId} switches off ${lineId}, which is not in any script`,
        });
      }
      continue;
    }
    for (const moveId of offs) {
      if (!onSet.has(moveId) || !effectsCount(scripts, moveId, activeRes)) continue;
      if (onSet.has(target.addedBy)) continue;
      const already = snags.some((snag) => snag.kind === 4 && snag.need === target.addedBy && snag.moves.includes(moveId));
      if (already) continue;
      snags.push({
        kind: 4,
        code: 'missing_need',
        twin: false,
        spot: lineId,
        node: target.node,
        moves: [moveId, target.addedBy],
        lines: [lineId],
        need: target.addedBy,
        detail: `move ${moveId} switches off ${lineId}, whose maker ${target.addedBy} is off`,
      });
    }
  }

  // Every snag lists `moves` by move id, UTF-16 code unit order (D-M1-23, spec 4.3).
  const merged = mergeBySpot(mergeBySpot(dedupeKind4(snags), 4), 5);
  for (const snag of merged) snag.moves = snag.moves.slice().sort(cmpCodeUnit);
  return merged;
}

function dormantChoices(scripts, moveList, activeRes, slot) {
  const choices = [];
  for (const id of moveList) {
    const sc = scripts[id];
    if (!sc?.resolves || activeRes.has(id)) continue;
    for (const line of sc.lines) {
      if (line.replaces !== slot) continue;
      choices.push({ move: id, line: line.id, bytes: line.bytes, dormant: true });
    }
  }
  return choices;
}

function isCommonLine(bytes) {
  const trimmed = String(bytes).replace(/\r\n|\n|\r/g, '').trim();
  return trimmed === '' || trimmed === '}';
}

function unique(ids) {
  return [...new Set(ids)];
}

function mergeBySpot(snags, kind) {
  const out = [];
  const grouped = new Map();
  for (const snag of snags) {
    if (snag.kind !== kind) {
      out.push(snag);
      continue;
    }
    const key = `${snag.node || ''}|${snag.spot}|${snag.need || ''}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, snag);
      out.push(snag);
      continue;
    }
    existing.moves = unique([...existing.moves, ...snag.moves]);
    existing.lines = unique([...(existing.lines || []), ...(snag.lines || [])]);
  }
  return out;
}

function dedupeKind4(snags) {
  const seen = new Set();
  const out = [];
  for (const snag of snags) {
    if (snag.kind !== 4) {
      out.push(snag);
      continue;
    }
    const key = `${snag.spot}|${snag.need}|${snag.moves.slice().sort().join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(snag);
  }
  return out;
}

/** Direct maker-move needs of a script. The move itself is not included. */
export function directNeedIds(idx, script) {
  const needs = new Set();
  const take = (lineId) => {
    if (!lineId || lineId === START || lineId === END) return;
    const line = idx.lines[lineId];
    if (line && line.addedBy !== script.id) needs.add(line.addedBy);
  };
  for (const line of script.lines) {
    take(line.after);
    take(line.before);
    take(line.replaces);
  }
  for (const lineId of script.off) take(lineId);
  for (const entry of script.entries) {
    const poolNode = idx.nodes[entry.pool];
    if (poolNode && poolNode.addedBy !== script.id) needs.add(poolNode.addedBy);
    const node = idx.nodes[entry.node];
    if (node && node.addedBy !== script.id) needs.add(node.addedBy);
  }
  for (const entryId of script.entryOff) {
    const entry = idx.entries[entryId];
    if (entry && entry.addedBy !== script.id) needs.add(entry.addedBy);
  }
  for (const attrId of script.attrOff) {
    const attr = idx.attrs[attrId];
    if (attr && attr.addedBy !== script.id) needs.add(attr.addedBy);
  }
  if (script.resolves) {
    for (const input of script.resolves.inputs) if (input !== script.id) needs.add(input);
  }
  return [...needs];
}
