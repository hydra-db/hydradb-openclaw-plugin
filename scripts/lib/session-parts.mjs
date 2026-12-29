// A session is saved as memories of at most PART_TURNS turns, its parts. When the current part is
// full, the next turn starts a new one, which repeats the last OVERLAP_TURNS turns: part 1 holds
// turns 1-50, part 2 turns 49-98, part 3 turns 97-146. After each turn only the current part is
// sent again. A full part does not change, so it is done once HydraDB has accepted it.
//
// A session in state.json holds:
//   turns         the turns of the current part
//   firstTurn     the number of the first of them in the session, 1 when absent
//   unsavedParts  the full parts HydraDB has not accepted yet: { id, firstTurn, turns }

import crypto from "node:crypto";

import { HOST } from "./host.mjs";

const PART_TURNS = 50;
const OVERLAP_TURNS = 2;
const NEW_TURNS_PER_PART = PART_TURNS - OVERLAP_TURNS;
// A session that is never saved, for example with captureMode "off", keeps this many full parts.
const MAX_UNSAVED_PARTS = 5;

// Part 1 has the id, title and text that sessions had before they could have more parts.
function describePart(sessionId, { firstTurn, turns }, workspaceName) {
  const number = (firstTurn - 1) / NEW_TURNS_PER_PART + 1;
  const lastTurn = firstTurn + turns.length - 1;
  const lines = [
    `# ${HOST.name} session`,
    ``,
    `session_id: ${sessionId}`,
    `workspace: ${workspaceName}`,
    ...(number > 1 ? [`part: ${number}`, `turns: ${firstTurn}-${lastTurn}`] : [`turn_count: ${turns.length}`])
  ];
  for (const [index, turn] of turns.entries()) {
    lines.push(``, `## Turn ${firstTurn + index}`, ``, `### User`, turn.user, ``, `### Assistant`, turn.assistant);
  }
  const text = lines.join("\n").trim();
  return {
    id: `claude-session:${sessionId}:memory${number > 1 ? `:${number}` : ""}`,
    title: `${HOST.name} session ${sessionId}${number > 1 ? `, part ${number}` : ""}`,
    text,
    hash: crypto.createHash("sha256").update(text).digest("hex"),
    firstTurn,
    lastTurn
  };
}

/** The session that a part's id belongs to; null for any other id. */
export function sessionIdOfPart(id) {
  return /^claude-session:(.*):memory(?::\d+)?$/.exec(id)?.[1] ?? null;
}

/** The last turn in the text of a part, from its heading on. A reply can quote the heading of another turn. */
export function lastTurnOf(text) {
  const [, number] = /^(?:turn_count: |turns: \d+-)(\d+)$/m.exec(text);
  return text.slice(text.lastIndexOf(`\n## Turn ${number}\n`) + 1);
}

/**
 * The parts of a session whose turns are still kept, oldest first: the full ones that are not
 * saved, then the current one. `isSaved` tells whether HydraDB accepted the part as it is now.
 * @returns {{ id: string, title: string, text: string, hash: string, firstTurn: number, lastTurn: number,
 *   isCurrent: boolean, isSaved: boolean }[]}
 */
export function sessionParts(sessionId, session, workspaceName) {
  if (!session?.turns?.length) return [];
  const current = describePart(sessionId, { firstTurn: session.firstTurn ?? 1, turns: session.turns }, workspaceName);
  return [
    ...(session.unsavedParts ?? []).map((part) => ({ ...describePart(sessionId, part, workspaceName), isCurrent: false, isSaved: false })),
    { ...current, isCurrent: true, isSaved: current.hash === session.lastSessionTranscriptHash }
  ];
}

/**
 * Add a turn to the current part of a session, or to a new part when that one is full.
 * @returns {string[]} the ids of unsaved parts that are not kept any longer
 */
export function addTurn(sessionId, session, turn, workspaceName) {
  if (!Array.isArray(session.turns)) session.turns = [];
  let dropped = [];
  if (session.turns.length >= PART_TURNS) {
    const { id, firstTurn, isSaved } = sessionParts(sessionId, session, workspaceName).at(-1);
    if (!isSaved) {
      const unsaved = [...(session.unsavedParts ?? []), { id, firstTurn, turns: session.turns }];
      session.unsavedParts = unsaved.slice(-MAX_UNSAVED_PARTS);
      dropped = unsaved.slice(0, -MAX_UNSAVED_PARTS).map((part) => part.id);
    }
    session.turns = session.turns.slice(-OVERLAP_TURNS);
    session.firstTurn = firstTurn + NEW_TURNS_PER_PART;
  }
  session.turns.push(turn);
  session.turnsUpdatedAt = turn.savedAt;
  return dropped;
}

/** Record that HydraDB accepted `part`, as sessionParts() returned it. */
export function markPartSaved(session, part) {
  if (part.isCurrent) {
    session.lastSessionTranscriptHash = part.hash;
    session.lastSessionTranscriptUpdatedAt = new Date().toISOString();
  } else {
    dropPart(session, part.id);
  }
}

/** Do not keep a full part any longer. */
export function dropPart(session, id) {
  session.unsavedParts = session.unsavedParts?.filter((part) => part.id !== id);
}
