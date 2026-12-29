// How a session is divided into memories (scripts/lib/session-parts.mjs), over a whole
// conversation, and that writers of state.json keep a part's turns and its number together.
//
//   node --test tests/session-parts.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { addTurn, markPartSaved, sessionIdOfPart, sessionParts } from "../scripts/lib/session-parts.mjs";
import { markAccepted, readPendingIngest, readState, writeState } from "../scripts/lib/state.mjs";

const turn = (number) => ({ user: `question ${number}`, assistant: `answer ${number}`, savedAt: new Date(number * 1000).toISOString() });
const unsaved = (session) => sessionParts("s", session, "ws").filter((part) => !part.isSaved);
const ranges = (parts) => parts.map((part) => [part.id, part.firstTurn, part.lastTurn]);

/** Talk from turn 1 to `count`; `save(part, number)` tells whether HydraDB accepts a part then. */
function talk(count, save) {
  const session = {};
  const sent = [];
  const dropped = [];
  for (let number = 1; number <= count; number += 1) {
    dropped.push(...addTurn("s", session, turn(number), "ws"));
    for (const part of unsaved(session)) {
      sent.push(part);
      if (save(part, number)) markPartSaved(session, part);
    }
  }
  return { session, dropped, sent, stored: new Map(sent.map((part) => [part.id, part])) };
}

test("150 turns are in four memories that overlap by 2 turns, and each turn sends one memory", () => {
  const { session, sent, stored } = talk(150, () => true);
  assert.deepEqual(ranges([...stored.values()]), [
    ["claude-session:s:memory", 1, 50],
    ["claude-session:s:memory:2", 49, 98],
    ["claude-session:s:memory:3", 97, 146],
    ["claude-session:s:memory:4", 145, 150]
  ]);
  assert.equal(sent.length, 150);
  for (const part of stored.values()) {
    for (let number = part.firstTurn; number <= part.lastTurn; number += 1) {
      assert.ok(part.text.includes(`## Turn ${number}\n\n### User\nquestion ${number}\n\n### Assistant\nanswer ${number}`), `${part.id} lacks turn ${number}`);
    }
  }
  assert.deepEqual(session.unsavedParts ?? [], []);
  assert.equal(session.turns.length, 6);
});

test("a full memory that is not accepted does not hold up the next ones, and keeps its turns", () => {
  const { session, stored } = talk(150, (part, number) => part.id !== "claude-session:s:memory" || number < 50);
  assert.deepEqual(ranges(unsaved(session)), [["claude-session:s:memory", 1, 50]]);
  assert.deepEqual([...stored.values()].map((part) => part.lastTurn), [50, 98, 146, 150]);
});

test("a session that is never saved keeps its last five full memories and the current one", () => {
  const { session, dropped } = talk(350, () => false);
  assert.deepEqual(unsaved(session).map((part) => [part.firstTurn, part.lastTurn]), [[97, 146], [145, 194], [193, 242], [241, 290], [289, 338], [337, 350]]);
  assert.deepEqual(dropped, ["claude-session:s:memory", "claude-session:s:memory:2"]);
});

test("the session of a memory is found from its id", () => {
  for (const session of ["s", "agent:main:x", "a:memory"]) {
    for (const part of ["", ":2", ":13"]) assert.equal(sessionIdOfPart(`claude-session:${session}:memory${part}`), session);
  }
  assert.equal(sessionIdOfPart("claude-turn:s:1700000000000"), null);
});

test("a writer with older turns does not change which part the newer turns are", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "session-parts-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const seed = await readState(dataDir);
  seed.sessions.s = talk(50, () => false).session;
  await writeState(dataDir, seed);

  const older = await readState(dataDir);
  const newer = await readState(dataDir);
  addTurn("s", newer.sessions.s, turn(51), "ws");
  await writeState(dataDir, newer);
  older.sessions.s.pendingPrompt = "question 52";
  older.sessions.s.pendingPromptUpdatedAt = new Date().toISOString();
  await writeState(dataDir, older);

  const { s } = (await readState(dataDir)).sessions;
  assert.equal(s.pendingPrompt, "question 52");
  assert.deepEqual(ranges(sessionParts("s", s, "ws")), [["claude-session:s:memory", 1, 50], ["claude-session:s:memory:2", 49, 51]]);
});

test("the texts kept to be sent again are those of the last six memories of each session", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hydradb-newest-"));
  const scope = { database: "db", collection: "" };
  const ids = Array.from({ length: 8 }, (_, index) => `claude-session:s:memory${index ? `:${index + 1}` : ""}`);
  try {
    for (const id of [...ids, "claude-session:other:memory"]) {
      for (const text of ["one", "two"]) await markAccepted(dataDir, scope, [id], new Map([[id, { title: id, text }]]));
    }
    const entries = await readPendingIngest(dataDir, scope);
    assert.equal(entries.length, 9);
    assert.deepEqual(entries.filter((entry) => entry.newest).map((entry) => entry.id), [...ids.slice(2), "claude-session:other:memory"]);
    assert.ok(entries.every((entry) => !entry.newest || entry.newest.text === "two"));
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
