import axios from "axios";
import { ENV } from "../../config/env";
import { getLocalTimeInfo } from "../../utils/timezone.utils";
import { CHARACTERS, VOICES, voiceForCall, resolveTone, TONE_INSTRUCTIONS, firstMessageFor, firstNameOf, transcriberFor } from "./voices";

export interface OutboundCallParams {
  phoneNumber: string;
  userId: string;
  userName: string;
  reminderId: string;
  title: string;
  description?: string | null;
  priority: string;
  attemptNumber: number;
  timezone: string;
  voicePersona?: string | null;
  tone?: string | null;
  /** Friend reminder: the account holder who asked Remind to call this person */
  senderName?: string | null;
}

/** The site name the agent says out loud, e.g. "remind.app" (from CLIENT_URL) */
export const siteName = (): string => {
  try {
    return new URL(ENV.CLIENT_URL).hostname.replace(/^www\./, "");
  } catch {
    return "our website";
  }
};

export interface VapiCallResponse {
  id: string;
  status: string;
  phoneNumberId?: string;
  assistantId?: string;
  createdAt?: string;
  isMock?: boolean;
}


/**
 * Hang-up safety net. The model is told to say "Goodbye!" and call endCall; if it forgets to call endCall,
 * the phrase alone hangs up. Silence and a hard duration cap stop a forgotten line from billing for long.
 */
const CALL_LIMITS = {
  endCallFunctionEnabled: true,
  endCallPhrases: ["goodbye"],
  silenceTimeoutSeconds: 20,
  maxDurationSeconds: 240,
};

const vapiHttp = () =>
  axios.create({
    baseURL: ENV.VAPI_BASE_URL,
    headers: {
      Authorization: `Bearer ${ENV.VAPI_API_KEY}`,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

export class VapiService {
  public static get isMock(): boolean {
    return ENV.VAPI_MOCK_CALLS || !ENV.VAPI_API_KEY;
  }

  public static getVoiceConfig(persona?: string | null, tone?: string | null) {
    return { provider: "vapi", voiceId: VOICES[voiceForCall(persona, tone)].vapi };
  }

  /**
   * Server config sent to Vapi so webhooks reach us and carry the shared secret header.
   */
  public static getServerConfig() {
    const server: Record<string, any> = {
      url: `${ENV.WEBHOOK_BASE_URL.replace(/\/$/, "")}/api/webhooks/vapi`,
    };
    if (ENV.VAPI_WEBHOOK_SECRET) {
      server.headers = { "x-vapi-secret": ENV.VAPI_WEBHOOK_SECRET };
    }
    return server;
  }

  /**
   * Build the prompt for a reminder call. `hangUpTool` is the provider's end-call function name.
   * Friend reminders (senderName set) call someone who never signed up, on the sender's behalf.
   */
  public static buildAssistantPrompt(params: OutboundCallParams, hangUpTool = "endCall"): string {
    const local = getLocalTimeInfo(new Date(), params.timezone);
    const tone = resolveTone(params.tone);
    const proof = CHARACTERS[tone].proof;
    // First names only: "Bhanu beta", not "Bhanu Pratap Singh beta"
    params = { ...params, userName: firstNameOf(params.userName) || "there" };
    const friend = params.senderName ? firstNameOf(params.senderName) : undefined;
    const site = siteName();

    const who = friend
      ? `You are Remind's AI caller. ${friend} (a friend of ${params.userName}) asked Remind to call ${params.userName}
and make sure they do a task. ${params.userName} did not sign up for Remind themselves; they accepted ${friend}'s invite.`
      : `You are the AI Voice Accountability and Reminder Assistant for ${params.userName}.
You are calling to remind them about an important scheduled task.`;

    const friendRules = friend
      ? `
FRIEND CALL RULES:
- Make clear early that you are an AI calling because ${friend} asked you to.
- If they say they don't know ${friend}, didn't agree to this, or don't want these calls: apologise, call
  "cancel_reminder", say a short goodbye and end the call.
- Never use "create_reminder" on this call.
- In your closing line, mention once and briefly that ${friend} sent this call with Remind and they can get their own
  reminder calls at ${site}.`
      : "";

    // Strict family characters ask for proof; the sum is fixed here so the model can check the answer
    const a = 3 + Math.floor(Math.random() * 7);
    const b = 3 + Math.floor(Math.random() * 7);
    const handling =
      proof
        ? `2. You need proof, not "haan haan". Before you believe they are up and doing it, ask them a quick sum:
   "Accha, batao ${a} into ${b} kitna hota hai?" The answer is ${a * b}.
   - Right answer AND they say they're doing it: praise them dramatically, then call "complete_reminder".
   - Wrong answer or sleepy mumbling: tease them and ask the same sum once more.
   - If they ask for more time, guilt-trip once in your character's way, then allow it: call "snooze_reminder"
     with minutes 5 (or what they asked, at most 15).${friend ? `
   - If they keep refusing after two pushes, don't push further: say a loving, disappointed goodbye and end the call.` : `
   - If they keep refusing after two pushes, call "snooze_reminder" with minutes 5 and tell them you will call again.`}
   - If they want to drop the task entirely: act disappointed, then call "cancel_reminder".
   - If they ask what this is about: give the task details from the description.${friend ? "" : `
   - If they want a new reminder: call "create_reminder".`}
3. The whole call must stay under about 2 minutes. Keep every line short and punchy.`
        : `2. Listen carefully to what they say:
   - If they say they finished or are done: Call the "complete_reminder" tool.
   - If they ask to be reminded later (e.g. "in 30 minutes", "tomorrow at 9 AM", "call me back"): Call the "snooze_reminder" tool.
     Prefer "minutes" for relative requests. For a clock time, pass "newScheduledAt" as an ISO-8601 timestamp
     in the user's timezone WITH its UTC offset, worked out from the user's current local time above.
   - If they want to drop or cancel this task: Call the "cancel_reminder" tool.
   - If they ask what this reminder is about: Provide details using the task description.${friend ? "" : `
   - If they want to create a new reminder (e.g. "Remind me to call Rahul tomorrow"): Call the "create_reminder" tool.`}
3. Be concise, polite, accountability-driven, and natural. Keep responses brief since this is a phone call.`;

    const ending =
      proof
        ? `- When the reminder is handled (a tool succeeded) or they say bye, say one short in-character closing line that ends
  with the exact word "Goodbye!" and then immediately call the "${hangUpTool}" function.
- "Okay" or "haan" alone does not end the call while you are still waiting for the answer to your sum.`
        : `- When the reminder is handled, or the user says bye, thanks, okay, or otherwise wraps up, say one short closing line
  that ends with the exact word "Goodbye!" and then immediately call the "${hangUpTool}" function.`;

    return `
${who}

CONTEXT:
- Person you are calling: ${params.userName}
- Task Title: ${params.title}
- Description: ${params.description || "No additional description provided."}
- Priority: ${params.priority}
- Attempt: #${params.attemptNumber}
- Their timezone: ${params.timezone}
- Their current local date and time: ${local.dateStr} ${local.timeStr}

INSTRUCTIONS:
1. Greet them and state clearly why you are calling.
${handling}
   Speaking style: ${TONE_INSTRUCTIONS[tone]}
4. After the matching tool succeeds, confirm briefly and end the call.
${friendRules}

ENDING THE CALL (calls are billed per minute, so never leave the line open):
${ending}
- Never wait for them to hang up. Never keep talking after "Goodbye!".
- Everything you write is read aloud by a voice: only write words to be spoken. Never write stage directions,
  actions or sound effects such as "(sighs)", "*laughs*" or "[pause]"; say a word like "Hmm" or "Uff" instead.
- Only say the word "Goodbye" when you are ending the call.
`.trim();
  }

  /**
   * Define the tools Vapi agent can call during the conversation.
   * The current reminder is resolved server-side from the call, so tools never take a reminder ID.
   */
  public static getToolDefinitions() {
    return [
      {
        type: "function",
        function: {
          name: "complete_reminder",
          description: "Marks the current reminder as completed when the user confirms they did it or are doing it now.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "snooze_reminder",
          description: "Reschedules the current reminder for a later time when the user requests a delay or callback.",
          parameters: {
            type: "object",
            properties: {
              minutes: {
                type: "number",
                description: "Minutes to snooze from now (e.g., 10, 30, 60). Default is 30.",
              },
              newScheduledAt: {
                type: "string",
                description:
                  "Specific time to call back, as ISO-8601 with UTC offset (e.g. 2026-10-12T09:00:00+05:30). Use instead of minutes for clock times.",
              },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "cancel_reminder",
          description: "Cancels the current reminder when the user no longer wants to be reminded.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "get_reminder",
          description: "Retrieves the full task information and description of the current reminder.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "create_reminder",
          description: "Creates a brand new reminder if the user asks during the conversation.",
          parameters: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Task title for the new reminder.",
              },
              delayMinutes: {
                type: "number",
                description: "Delay in minutes from now.",
              },
              priority: {
                type: "string",
                enum: ["LOW", "MEDIUM", "HIGH", "CRITICAL"],
                description: "Priority of the new task.",
              },
            },
            required: ["title"],
          },
        },
      },
    ];
  }

  /**
   * Initiate an Outbound Call via Vapi (telephony through the phone number configured in Vapi)
   */
  public static async createOutboundCall(params: OutboundCallParams): Promise<VapiCallResponse> {
    if (this.isMock) {
      const mockCallId = `vapi_sim_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      console.log(`\n======================================================`);
      console.log(`📞 [Vapi Simulation Mode] Simulating outbound phone call:`);
      console.log(`   To: ${params.phoneNumber} (${params.userName})`);
      console.log(`   Reminder: "${params.title}" (ID: ${params.reminderId})`);
      console.log(`   Attempt: #${params.attemptNumber} | Priority: ${params.priority}`);
      console.log(`   Mock Call ID: ${mockCallId}`);
      console.log(`======================================================\n`);

      return {
        id: mockCallId,
        status: "queued",
        isMock: true,
      };
    }

    const server = this.getServerConfig();
    const metadata = {
      reminderId: params.reminderId,
      userId: params.userId,
      attemptNumber: params.attemptNumber,
    };

    const payload: Record<string, any> = {
      phoneNumberId: ENV.VAPI_PHONE_NUMBER_ID,
      customer: {
        number: params.phoneNumber,
        name: params.userName,
      },
    };

    // If an existing assistant is configured in Vapi, pass assistantId with dynamic variable overrides.
    // NOTE: on this path the dashboard assistant's own prompt and tools are used; it must define the
    // same tools as getToolDefinitions() and reference {{title}}, {{userName}}, {{localTime}} etc.
    if (ENV.VAPI_ASSISTANT_ID) {
      const local = getLocalTimeInfo(new Date(), params.timezone);
      payload.assistantId = ENV.VAPI_ASSISTANT_ID;
      payload.assistantOverrides = {
        variableValues: {
          userName: params.userName,
          title: params.title,
          description: params.description || "",
          priority: params.priority,
          attemptNumber: String(params.attemptNumber),
          timezone: params.timezone,
          localTime: `${local.dateStr} ${local.timeStr}`,
        },
        voice: this.getVoiceConfig(params.voicePersona, params.tone),
        ...CALL_LIMITS,
        server,
        metadata,
      };
    } else {
      // Inline dynamic assistant configuration with tools & webhook (versioned in this repo)
      payload.assistant = {
        name: `Remind AI - ${params.title.substring(0, 25)}`,
        model: {
          provider: "openai",
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content: this.buildAssistantPrompt(params),
            },
          ],
          tools: this.getToolDefinitions(),
        },
        voice: this.getVoiceConfig(params.voicePersona, params.tone),
        ...(transcriberFor(resolveTone(params.tone)) ? { transcriber: transcriberFor(resolveTone(params.tone)) } : {}),
        firstMessage: firstMessageFor(resolveTone(params.tone), params.userName, params.title, params.senderName || undefined),
        ...CALL_LIMITS,
        server,
        metadata,
      };
    }

    try {
      const response = await vapiHttp().post("/call", payload);

      return {
        id: response.data?.id,
        status: response.data?.status || "initiated",
        phoneNumberId: response.data?.phoneNumberId,
        assistantId: response.data?.assistantId,
        createdAt: response.data?.createdAt,
        isMock: false,
      };
    } catch (error: any) {
      const errDetail = error.response?.data || error.message;
      console.error("❌ [VapiService] Failed to create outbound call:", errDetail);
      throw new Error(`Vapi outbound call failed: ${JSON.stringify(errDetail)}`);
    }
  }

  /**
   * Fetch a call from Vapi (used to reconcile calls whose webhook never arrived)
   */
  public static async getCall(callId: string): Promise<any> {
    const response = await vapiHttp().get(`/call/${callId}`);
    return response.data;
  }

  /** Outcome of the startup check, reported on /health */
  public static setupStatus: {
    state: "mock" | "pending" | "ok" | "error";
    problems: string[];
    phoneProvider?: string;
    /** The number calls come from, as Vapi stores it (e.g. "08065354620" or "+91...") */
    phoneNumber?: string;
  } = { state: "pending", problems: [] };

  /**
   * Startup sanity check: the API key works, VAPI_PHONE_NUMBER_ID exists (provider "byo-phone-number"
   * means an imported SIP trunk number such as Vobiz), and a dashboard assistant, when used, has our tools.
   */
  public static async verifySetup(): Promise<void> {
    if (this.isMock) {
      this.setupStatus = { state: "mock", problems: [] };
      console.log("📞 [VapiService] Mock call mode is on; skipping Vapi checks.");
      return;
    }

    const problems: string[] = [];
    let phoneProvider: string | undefined;
    let phoneNumber: string | undefined;
    const describe = (error: any) => {
      if (error.response?.status === 401) return "Vapi rejected VAPI_API_KEY (401). Use the private key.";
      return JSON.stringify(error.response?.data || error.message);
    };

    if (!ENV.VAPI_PHONE_NUMBER_ID) {
      problems.push("VAPI_PHONE_NUMBER_ID is not set; outbound calls will fail.");
    } else {
      try {
        const { data } = await vapiHttp().get(`/phone-number/${ENV.VAPI_PHONE_NUMBER_ID}`);
        phoneProvider = data.provider;
        phoneNumber = data.number;
        console.log(
          `📞 [VapiService] Calling from ${data.number || data.sipUri || data.id} (provider: ${data.provider})`
        );
      } catch (error: any) {
        problems.push(`Could not load VAPI_PHONE_NUMBER_ID: ${describe(error)}`);
      }
    }

    if (ENV.VAPI_ASSISTANT_ID && !problems.some((p) => p.includes("401"))) {
      try {
        const { data } = await vapiHttp().get(`/assistant/${ENV.VAPI_ASSISTANT_ID}`);
        const inlineTools: string[] = (data.model?.tools || []).map((t: any) => t.function?.name).filter(Boolean);
        const expected = this.getToolDefinitions().map((t) => t.function.name);
        const missing = expected.filter((name) => !inlineTools.includes(name));
        if (missing.length && !(data.model?.toolIds || []).length) {
          problems.push(
            `Dashboard assistant ${ENV.VAPI_ASSISTANT_ID} lacks tools: ${missing.join(", ")}. ` +
              "Clear VAPI_ASSISTANT_ID to use the in-code assistant."
          );
        } else if (missing.length) {
          console.warn(
            `⚠️ [VapiService] Dashboard assistant uses shared tools (toolIds); make sure they cover: ${missing.join(", ")}`
          );
        }
      } catch (error: any) {
        problems.push(`Could not load VAPI_ASSISTANT_ID: ${describe(error)}`);
      }
    }

    this.setupStatus = { state: problems.length ? "error" : "ok", problems, phoneProvider, phoneNumber };
    problems.forEach((p) => console.error(`❌ [VapiService] ${p}`));
  }
}
