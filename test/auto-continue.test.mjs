import test from "node:test";
import assert from "node:assert/strict";
import { apply, inject, name } from "../index.js";

const ERROR = Object.freeze({
  kind: "error",
  error: { code: "UNKNOWN", message: "boom" },
});

function harness(config = {}) {
  const handlers = new Map();
  const disposers = [];
  const commands = new Map();
  const agents = new Map();
  const warnings = [];
  const ctx = {
    logger: { warn: (...args) => warnings.push(args), debug: () => {} },
    agents: { get: (id) => agents.get(id) },
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
    effect(factory) {
      const dispose = factory();
      if (typeof dispose === "function") disposers.push(dispose);
    },
  };
  const agent = {
    id: "session-1",
    session: { id: "session-1", header: { origin: "user" } },
    status: "idle",
    followups: [],
    inbox: {
      nextTurn: [],
      nextStep: [],
      remove(id) {
        const i = this.nextTurn.findIndex((message) => message.id === id);
        if (i < 0) return false;
        this.nextTurn.splice(i, 1);
        return true;
      },
    },
    followup(message) {
      this.followups.push(message);
      this.inbox.nextTurn.push(message);
      this.status = "running";
    },
  };
  agents.set(agent.id, agent);
  apply(ctx, { enabledByDefault: true, ...config });
  const emit = (event, ...args) => {
    for (const handler of handlers.get(event) ?? []) handler(...args);
  };
  let turn = 0;
  const stop = (reason = { kind: "completed" }) => {
    agent.status = "running";
    emit("session/event", agent.session, {
      type: "turn/end",
      data: { turn: ++turn, reason },
    });
    agent.status = "idle";
    emit("agent/status", { agent, status: "idle" });
  };
  return { agent, ctx, emit, stop, commands, disposers, warnings, agents };
}

const textOf = (message) =>
  message.content.find((block) => block.type === "text")?.text;

test("exports the expected Host plugin face and no required imports", () => {
  assert.equal(name, "auto-continue");
  assert.deepEqual(inject, ["agents", "sessions", "commands"]);
});

test("only an error turn sends 继续 after idle; a completed answer ends the retry chain", () => {
  const h = harness();
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 1);
  const message = h.agent.followups[0];
  assert.equal(message.role, "user");
  assert.equal(message.source.kind, "auto-continue");
  assert.equal(textOf(message), "继续");
  assert.equal(typeof message.id, "string");
  h.emit("agent/status", { agent: h.agent, status: "idle" });
  assert.equal(h.agent.followups.length, 1);

  h.stop({ kind: "completed" });
  assert.equal(h.agent.followups.length, 1);
  h.emit("agent/status", { agent: h.agent, status: "idle" });
  assert.equal(h.agent.followups.length, 1);

  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 2);
  assert.notEqual(h.agent.followups[0].id, h.agent.followups[1].id);
});

test("completed, blocked, max-tokens, interrupted, forked and aborted stops do not continue", () => {
  const reasons = [
    { kind: "completed" },
    { kind: "blocked" },
    { kind: "max-tokens" },
    { kind: "interrupted" },
    { kind: "forked" },
    { kind: "aborted", reason: { kind: "user" } },
    { kind: "aborted", reason: { kind: "parent" } },
    { kind: "aborted", reason: { kind: "hook", reason: "test" } },
  ];
  for (const reason of reasons) {
    const h = harness();
    h.stop(reason);
    assert.equal(h.agent.followups.length, 0, JSON.stringify(reason));
    h.emit("agent/status", { agent: h.agent, status: "idle" });
    assert.equal(h.agent.followups.length, 0, JSON.stringify(reason));
  }
  const errored = harness();
  errored.stop(ERROR);
  assert.equal(errored.agent.followups.length, 1);
  const disposed = harness();
  disposed.stop({ kind: "aborted", reason: { kind: "disposed" } });
  assert.equal(disposed.agent.followups.length, 0);
});

test("a later completed turn clears an error retry that was still waiting for idle", () => {
  const h = harness();
  h.agent.status = "running";
  h.emit("session/event", h.agent.session, {
    type: "turn/end",
    data: { turn: 1, reason: ERROR },
  });
  assert.equal(h.agent.followups.length, 0);
  h.emit("session/event", h.agent.session, {
    type: "turn/end",
    data: { turn: 2, reason: { kind: "completed" } },
  });
  h.agent.status = "idle";
  h.emit("agent/status", { agent: h.agent, status: "idle" });
  assert.equal(h.agent.followups.length, 0);
});

test("repeated errors retry each time and a final completed answer stops further sends", () => {
  const h = harness();
  h.stop(ERROR);
  h.stop(ERROR);
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 3);
  h.stop({ kind: "completed" });
  assert.equal(h.agent.followups.length, 3);
  h.emit("agent/status", { agent: h.agent, status: "idle" });
  assert.equal(h.agent.followups.length, 3);
});

test("subagents are skipped by default and opt in with includeSubagents", () => {
  const h = harness();
  h.agent.session.header.origin = "subagent";
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 0);
  const optedIn = harness({ includeSubagents: true });
  optedIn.agent.session.header.origin = "subagent";
  optedIn.stop(ERROR);
  assert.equal(optedIn.agent.followups.length, 1);
});

test("off removes a queued retry and blocks later errors; on re-enables", () => {
  const h = harness();
  const command = h.commands.get("autocontinue");
  assert.ok(command);
  h.stop(ERROR);
  assert.equal(h.agent.inbox.nextTurn.length, 1);
  assert.equal(
    command.handler({ agent: h.agent, rawInput: " off" }).kind,
    "success",
  );
  assert.equal(h.agent.inbox.nextTurn.length, 0);
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 1);
  assert.equal(textOf(h.agent.followups[0]), "继续");
  assert.equal(
    command.handler({ agent: h.agent, rawInput: " on" }).kind,
    "success",
  );
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 2);
});

test("status explains error-only retry, stays read-only, and an unknown action returns an error", () => {
  const h = harness();
  const command = h.commands.get("autocontinue");
  const status = command.handler({ agent: h.agent, rawInput: "" });
  assert.equal(status.kind, "success");
  assert.match(status.text, /已开启/);
  assert.match(status.text, /error/);
  assert.match(status.text, /completed/);
  assert.equal(h.agent.followups.length, 0);
  const unknown = command.handler({ agent: h.agent, rawInput: "wat" });
  assert.equal(unknown.kind, "error");
  assert.match(unknown.text, /\/autocontinue/);
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 1);
});

test("enabledByDefault false leaves errors alone until enabled", () => {
  const h = harness({ enabledByDefault: false });
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 0);
  assert.equal(
    h.commands.get("autocontinue").handler({ agent: h.agent, rawInput: " on" })
      .kind,
    "success",
  );
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 1);
});

test("the already-idle microtask fallback sends once for an error and not for completion", async () => {
  const h = harness();
  h.emit("session/event", h.agent.session, {
    type: "turn/end",
    data: { turn: 1, reason: ERROR },
  });
  await Promise.resolve();
  assert.equal(h.agent.followups.length, 1);

  const done = harness();
  done.emit("session/event", done.agent.session, {
    type: "turn/end",
    data: { turn: 1, reason: { kind: "completed" } },
  });
  await Promise.resolve();
  assert.equal(done.agent.followups.length, 0);
});

test("unloading the plugin stops all future sends", () => {
  const h = harness();
  for (const dispose of h.disposers) dispose();
  h.stop(ERROR);
  assert.equal(h.agent.followups.length, 0);
});
