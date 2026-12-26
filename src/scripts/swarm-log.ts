#!/usr/bin/env bun
// SubagentStart / SubagentStop / TaskCreated / TaskCompleted hook: append a
// human-readable line to ~/.claude/swarm.log and a structured JSONL record to
// ~/.claude/logs/swarm-events.jsonl.
//
// Usage: bun swarm-log.ts <event>
//   event = start | stop | task | complete
// Input:
//   stdin JSON   — Claude Code hook payload (agent_type / subagent_type,
//                  agent_id, task_subject / subject, task_id, session_id)
//   env fallback — AGENT_TYPE, AGENT_ID, TASK_SUBJECT, TASK_ID, SESSION_ID

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { readHookInput, runHook } from "../lib/hook-runtime.ts";
import { claudePath, isoNow } from "../lib/platform.ts";

type SwarmEvent = "start" | "stop" | "task" | "complete";

type SwarmHookInput = {
  agent_type?: unknown;
  subagent_type?: unknown;
  agent_id?: unknown;
  task_subject?: unknown;
  subject?: unknown;
  task_id?: unknown;
  session_id?: unknown;
  last_assistant_message?: unknown;
};

interface SwarmEventRecord {
  ts: string;
  event: SwarmEvent;
  session_id?: string;
  agent_type?: string;
  agent_id?: string;
  task_id?: string;
  task_subject?: string;
}

function isSwarmEvent(value: string): value is SwarmEvent {
  return value === "start" || value === "stop" || value === "task" || value === "complete";
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeLogText(value: string): string {
  // Prevent embedded newlines or control characters from forging lines in swarm.log.
  let out = "";
  let inControl = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      if (!inControl) {
        out += " ";
        inControl = true;
      }
    } else {
      out += value[i];
      inControl = false;
    }
  }
  return out.trim();
}

await runHook(async () => {
  const rawEvent = process.argv[2] ?? "";
  if (!isSwarmEvent(rawEvent)) {
    // Unknown event — silent no-op rather than fail a hook.
    process.exit(0);
  }
  const event: SwarmEvent = rawEvent;

  const input = await readHookInput<SwarmHookInput>({
    agent_type: "AGENT_TYPE",
    agent_id: "AGENT_ID",
    task_subject: "TASK_SUBJECT",
    task_id: "TASK_ID",
    session_id: "SESSION_ID",
  });

  const agentType =
    nonEmpty(input.agent_type) ?? nonEmpty(input.subagent_type) ?? nonEmpty(process.env.AGENT_TYPE);
  const agentId = nonEmpty(input.agent_id) ?? nonEmpty(process.env.AGENT_ID);
  const taskSubject =
    nonEmpty(input.task_subject) ?? nonEmpty(input.subject) ?? nonEmpty(process.env.TASK_SUBJECT);
  const taskId = nonEmpty(input.task_id) ?? nonEmpty(process.env.TASK_ID);
  const sessionId = nonEmpty(input.session_id) ?? nonEmpty(process.env.SESSION_ID);

  const ts = isoNow();
  const safeAgentType = agentType ? sanitizeLogText(agentType) : "?";
  const safeAgentId = agentId ? sanitizeLogText(agentId) : "?";
  const safeTaskSubject = taskSubject ? sanitizeLogText(taskSubject) : "?";
  let line: string;
  switch (event) {
    case "start":
      line = `${ts} [Swarm] Agent started: ${safeAgentType} (${safeAgentId})`;
      break;
    case "stop":
      line = `${ts} [Swarm] Agent stopped: ${safeAgentType} (${safeAgentId})`;
      break;
    case "task":
      line = `${ts} [Swarm] Task created: ${safeTaskSubject}`;
      break;
    case "complete":
      line = `${ts} [Swarm] Task completed: ${safeTaskSubject}`;
      break;
  }

  const record: SwarmEventRecord = { ts, event };
  if (sessionId !== undefined) record.session_id = sessionId;
  if (agentType !== undefined) record.agent_type = agentType;
  if (agentId !== undefined) record.agent_id = agentId;
  if (taskId !== undefined) record.task_id = taskId;
  if (taskSubject !== undefined) record.task_subject = taskSubject;

  const logPath = claudePath("swarm.log");
  const eventsPath = claudePath("logs", "swarm-events.jsonl");

  await Promise.all([
    mkdir(dirname(logPath), { recursive: true })
      .then(() => appendFile(logPath, `${line}\n`))
      .catch(() => {}),
    mkdir(dirname(eventsPath), { recursive: true })
      .then(() => appendFile(eventsPath, `${JSON.stringify(record)}\n`))
      .catch(() => {}),
  ]);
});
