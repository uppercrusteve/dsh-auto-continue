/**
 * Retry the main conversation only when a turn ended with an error: once
 * the whole agent is idle, send one user message “继续”. A normal completed
 * answer ends the retry chain; blocked, cancelled, max-tokens, interrupted,
 * forked and disposed stops do not trigger a continuation. Use
 * /autocontinue off for a per-session pause. No runtime dependency outside
 * Node built-ins.
 */

import { randomUUID } from "node:crypto";

export const name = "auto-continue";
export const inject = ["agents", "sessions", "commands"];

const USAGE = "用法：/autocontinue [on|off|status]";

function renderReason(reason) {
  if (reason === undefined || reason === null) return "unknown";
  if (reason.kind === "aborted")
    return `aborted:${reason.reason?.kind ?? "unknown"}`;
  return String(reason.kind);
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabledByDefault?: boolean, continueText?: string, includeSubagents?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const defaultEnabled = config?.enabledByDefault !== false;
  const continueText =
    typeof config?.continueText === "string" &&
    config.continueText.trim() !== ""
      ? config.continueText.trim()
      : "继续";
  const includeSubagents = config?.includeSubagents === true;
  const states = new Map();
  let active = true;

  function warn(message, error) {
    try {
      ctx.logger?.warn?.(`auto-continue: ${message}`, error);
    } catch {
      // Logging must never interfere with continuation.
    }
  }

  function stateFor(agent) {
    let state = states.get(agent);
    if (state === undefined) {
      state = {
        enabled: defaultEnabled,
        pendingStop: false,
        continuationIds: new Set(),
      };
      states.set(agent, state);
    }
    return state;
  }

  function eligible(agent) {
    return includeSubagents || agent.session?.header?.origin !== "subagent";
  }

  function isLive(agent) {
    return active && ctx.agents.get(agent.id) === agent;
  }

  function dropTracked(state, messageId) {
    state.continuationIds.delete(messageId);
  }

  function maybeContinue(agent) {
    if (!active) return;
    const state = states.get(agent);
    if (state === undefined || !state.enabled || !state.pendingStop) return;
    if (!isLive(agent)) return;
    if (!eligible(agent)) {
      state.pendingStop = false;
      return;
    }

    // An error stop is claimed exactly once. Queueing the user message here
    // wakes the idle driver (or joins the next turn when another idle
    // listener woke it first). Only a later error turn will set pendingStop
    // again; a completed answer therefore ends the retry chain.
    state.pendingStop = false;
    const message = {
      id: randomUUID(),
      role: "user",
      content: [{ type: "text", text: continueText }],
      // A dedicated producer keeps this waking message visually distinct from
      // a human-typed prompt (the Chat UI shows a turn-trigger row for it).
      source: { kind: "auto-continue" },
    };
    try {
      agent.followup(message);
      state.continuationIds.add(message.id);
    } catch (error) {
      warn(`could not queue continuation for agent "${agent.id}"`, error);
    }
  }

  function removePendingContinuations(agent, state) {
    for (const id of [...state.continuationIds]) {
      try {
        const pending =
          agent.inbox?.nextTurn?.some((message) => message.id === id) === true;
        if (pending) agent.inbox.remove(id);
      } catch (error) {
        warn(
          `could not remove pending continuation for agent "${agent.id}"`,
          error,
        );
      }
      dropTracked(state, id);
    }
  }

  ctx.on("session/event", (session, event) => {
    if (event?.type !== "turn/end") return;
    const agent = ctx.agents.get(session.id);
    if (agent === undefined || agent.session !== session) return;
    const reason = event.data?.reason;
    // A disposed agent cannot receive another turn. The shipped session auto
    // resume plugin is responsible for recovering interrupted work on restart.
    if (reason?.kind === "aborted" && reason.reason?.kind === "disposed")
      return;
    const state = stateFor(agent);
    // Only a failed turn is retried. A completed answer ends the chain, and
    // non-error stops such as blocked/aborted/max-tokens never auto-continue.
    // Assigning (rather than only setting true) also clears an error stop
    // whose follow-up was superseded by a newer user turn.
    state.pendingStop =
      reason?.kind === "error" && state.enabled && eligible(agent);
    ctx.logger?.debug?.(
      `auto-continue: agent "${agent.id}" turn ${event.data?.turn} stopped (${renderReason(reason)})${state.pendingStop ? "; will retry after error" : "; will not continue"}`,
    );
    if (!state.pendingStop) return;
    // The usual path reaches idle through agent/status. This microtask also
    // covers a driver that happens to be idle already when turn/end fires.
    if (agent.status === "idle") {
      queueMicrotask(() => {
        if (isLive(agent) && agent.status === "idle") maybeContinue(agent);
      });
    }
  });

  ctx.on("agent/status", ({ agent, status }) => {
    if (status === "idle") maybeContinue(agent);
  });

  ctx.on("agent/inbox/claimed", ({ agent, message }) => {
    const state = states.get(agent);
    if (state !== undefined) dropTracked(state, message.id);
  });

  ctx.on("agent/inbox/discarded", ({ agent, message }) => {
    const state = states.get(agent);
    if (state !== undefined) dropTracked(state, message.id);
  });

  ctx.on("agent/disposed", ({ agent }) => {
    states.delete(agent);
  });

  ctx.commands.register({
    definitionId: "@local/dsh-auto-continue",
    name: "autocontinue",
    description: "任务出错时自动发送“继续”；正常答完即停止",
    input: { hint: "[on|off|status]" },
    handler: ({ agent, rawInput }) => {
      const action = rawInput.trim().toLowerCase();
      const state = stateFor(agent);
      if (action === "" || action === "status" || action === "状态") {
        const stateText = state.enabled ? "已开启" : "已关闭";
        const queued =
          state.enabled && state.pendingStop
            ? "，等待下一次空闲时发送“继续”重试"
            : "";
        return {
          kind: "success",
          text: `自动继续：${stateText}${queued}。\n当前设置：仅回合出错（error）时重试，正常答完（completed）后终止；继续文案“${continueText}”；${includeSubagents ? "包含" : "不包含"}子代理。\n${USAGE}`,
        };
      }
      if (action === "on" || action === "开启") {
        state.enabled = true;
        return {
          kind: "success",
          text: "自动继续：已开启。只有在任务回合出错（error）时才会发送“继续”重试；一次正常答完（completed）后立即终止。其他停止原因不会触发。使用 /autocontinue off 停止。",
        };
      }
      if (action === "off" || action === "关闭") {
        state.enabled = false;
        state.pendingStop = false;
        removePendingContinuations(agent, state);
        return {
          kind: "success",
          text: "自动继续：已关闭，并撤销了尚未被领取的“继续”。当前轮次结束后不会再自动继续。",
        };
      }
      return {
        kind: "error",
        text: `未知的自动继续操作：${action || "(空)"}。${USAGE}`,
      };
    },
  });

  ctx.effect(
    () => () => {
      active = false;
      states.clear();
    },
    "auto-continue lifecycle",
  );
}
