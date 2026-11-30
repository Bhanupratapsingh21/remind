/**
 * One-time Speko setup: creates (or reuses) the Remind agent, registers the reminder tools on it,
 * and subscribes our call webhook. Safe to re-run; it only adds what is missing.
 *
 *   npm run speko:setup
 *
 * Needs SPEKO_API_KEY and WEBHOOK_BASE_URL (the backend's public https origin) in backend/.env.
 */
import crypto from "crypto";
import axios from "axios";
import type { AgentRow, AgentToolRow, WebhookEndpoint } from "@spekoai/sdk";
import { ENV } from "../config/env";
import { VapiService } from "../modules/vapi/vapi.service";
import { describeSpekoError } from "../modules/speko/speko.service";

const http = axios.create({
  baseURL: ENV.SPEKO_BASE_URL,
  headers: { Authorization: `Bearer ${ENV.SPEKO_API_KEY}`, "Content-Type": "application/json" },
  timeout: 20000,
});

async function main() {
  if (!ENV.SPEKO_API_KEY) throw new Error("Set SPEKO_API_KEY in backend/.env first.");
  const base = ENV.WEBHOOK_BASE_URL.replace(/\/$/, "");
  if (!base.startsWith("https://")) {
    throw new Error(`WEBHOOK_BASE_URL must be a public https URL Speko can reach (now "${base}").`);
  }
  const toolsUrl = `${base}/api/webhooks/speko/tools`;
  const eventsUrl = `${base}/api/webhooks/speko/events`;

  const secret = ENV.SPEKO_WEBHOOK_SECRET || crypto.randomBytes(16).toString("hex");
  const newSecret = !ENV.SPEKO_WEBHOOK_SECRET;

  // 1. Agent. The per-call prompt replaces this one; it only has to be valid.
  let agent: AgentRow;
  if (ENV.SPEKO_AGENT_ID) {
    agent = (await http.get<AgentRow>(`/v1/agents/${ENV.SPEKO_AGENT_ID}`)).data;
    console.log(`Using agent ${agent.id} (${agent.name})`);
  } else {
    agent = (
      await http.post<AgentRow>("/v1/agents", {
        name: "Remind reminder caller",
        systemPrompt:
          "You call people to remind them about a task they scheduled. Keep it short, use the reminder tools, then say Goodbye and end the call.",
        intent: { language: ENV.SPEKO_LANGUAGE, optimizeFor: "latency" },
        maxDurationSeconds: 240,
      })
    ).data;
    console.log(`Created agent ${agent.id}`);
  }

  // 2. Tools: the same five tools as the Vapi assistant, answered by /api/webhooks/speko/tools
  const existing = (await http.get<AgentToolRow[] | { tools: AgentToolRow[] }>(`/v1/agents/${agent.id}/tools`)).data;
  const existingNames = new Set((Array.isArray(existing) ? existing : existing.tools || []).map((t: any) => t.name));
  for (const { function: fn } of VapiService.getToolDefinitions()) {
    if (existingNames.has(fn.name)) {
      console.log(`Tool ${fn.name} already registered`);
      continue;
    }
    await http.post(`/v1/agents/${agent.id}/tools`, {
      name: fn.name,
      description: fn.description,
      parameters: fn.parameters,
      source: { kind: "webhook", url: toolsUrl, secret, timeoutMs: 4000 },
    });
    console.log(`Registered tool ${fn.name}`);
  }

  // 3. Call webhook (status + end-of-call report) for this agent, signed with the same secret
  const hooks = (await http.get<WebhookEndpoint[] | { webhooks: WebhookEndpoint[] }>("/v1/webhooks")).data;
  const hookList = Array.isArray(hooks) ? hooks : hooks.webhooks || [];
  if (hookList.some((h) => h.url === eventsUrl)) {
    console.log(`Webhook ${eventsUrl} already subscribed`);
  } else {
    await http.post("/v1/webhooks", {
      name: "Remind call events",
      url: eventsUrl,
      events: ["call.status", "call.report"],
      allAgents: false,
      agentIds: [agent.id],
      signingSecretSource: "custom",
      signingSecret: secret,
    });
    console.log(`Subscribed ${eventsUrl} to call.status and call.report`);
  }

  console.log("\nAdd these to backend/.env (and to the server's environment):\n");
  console.log(`SPEKO_AGENT_ID=${agent.id}`);
  if (newSecret) console.log(`SPEKO_WEBHOOK_SECRET=${secret}`);
  console.log(`# then either CALL_PROVIDER=speko, or SPEKO_USER_IDS=<your user id> to try it on one account`);
  if (newSecret) {
    console.log("\nThe secret above was just generated and registered with Speko; save it now.");
  }
}

main().catch((error) => {
  console.error("Speko setup failed:", error.response ? describeSpekoError(error) : error.message);
  process.exit(1);
});
