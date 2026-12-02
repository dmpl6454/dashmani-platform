// Outreach — AI-written variations of one message (PRD rule 11). Optional: every recipient always
// gets the template variations; this adds a few more for a person to choose from.
//
// ⚠️ What the model is given is ONLY verified, staff-entered facts (the resolved variables). It
// never sees a caption, a bio or a website — text from outside is where a prompt injection would
// come from. And nothing it writes is trusted: messages.service drops any variation that fails a
// check, raises a warning, or contains a handle, link or number that is not in the facts.
import Anthropic from "@anthropic-ai/sdk";
import type { outreach as O } from "@dashmani/shared";
import { recordApiUsage } from "../api-usage.service";
import { outreachConfig } from "./config";

export interface AiRequest {
  recipientType: O.RecipientType;
  channel: O.Channel;
  tone: O.Tone;
  /** Resolved variables only (name → value). */
  facts: Record<string, string>;
  reachClaim: string;
  /** Rendered templates, as a style reference. */
  examples: Array<{ subject: string | null; body: string }>;
  count: number;
}
export interface AiResult {
  status: "ok" | "failed" | "refused";
  variants: Array<{ subject: string | null; body: string }>;
}
export type AiWriter = (req: AiRequest) => Promise<AiResult>;

const SCHEMA = {
  type: "object",
  properties: {
    variants: {
      type: "array",
      items: {
        type: "object",
        properties: { subject: { type: "string" }, body: { type: "string" } },
        required: ["subject", "body"],
        additionalProperties: false,
      },
    },
  },
  required: ["variants"],
  additionalProperties: false,
} as const;

const system = (req: AiRequest) => `You write short first-contact business messages for Digital Sukoon, a network of entertainment pages on Instagram and Facebook that sells campaign amplification to brands, agencies, talent managers and production houses.

You are given FACTS as JSON. Write ${req.count} different versions of one message to the recipient.

Hard rules. A version that breaks any of them is thrown away:
- Use only what is in FACTS. Never add a name, an @handle, a link, a number, a date, a statistic or a claim that is not there. If a fact is missing, write around it. Never guess and never leave a placeholder.
- Mention a person, a brand or an @handle only if it appears in FACTS.
- The only audience or performance claim allowed is FACTS.reach_claim, word for word. No other figures.
- The first sentence after the greeting is about the recipient's actual campaign (the campaign date, brand or product given). No openers such as "Hope you are doing well", "I am writing to" or "My name is".
- ${req.tone === "formal" ? "Formal, courteous" : req.tone === "professional" ? "Professional, direct" : "Conversational, direct"} tone. Plain words. No hype, no emojis, no exclamation marks, no bullet points.
- At most 70 words before the sign-off.
- Start with FACTS.greeting exactly as given, on its own line, followed by a blank line.
- End with FACTS.sender_name and FACTS.sender_phone on their own lines, exactly as given.
- ${req.channel === "email" ? "Also write a subject line of at most eight plain words." : "This is an Instagram message: the subject is an empty string."}
- The versions must differ in wording and angle, not in a word or two.

EXAMPLES shows messages the team already uses, for style and length only. Do not copy one.`;

let injected: AiWriter | null = null;
/** Tests only: replace the model (null restores it). */
export function setOutreachAiWriter(w: AiWriter | null): void {
  injected = w;
}

let client: Anthropic | null = null;
let inFlight = 0;
const MAX_IN_FLIGHT = 2;

const realWriter: AiWriter = async (req) => {
  // The SDK default is a 10-minute timeout with 2 retries; this runs on a person's click.
  client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 1 });
  const model = outreachConfig.aiModel();
  const msg = await client.messages.create({
    model,
    max_tokens: 16_000,
    system: system(req),
    messages: [{ role: "user", content: JSON.stringify({ FACTS: { ...req.facts, reach_claim: req.reachClaim }, RECIPIENT: req.recipientType, CHANNEL: req.channel, EXAMPLES: req.examples.slice(0, 3) }) }],
    output_config: { effort: outreachConfig.aiEffort(), format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
  });
  recordApiUsage({ provider: "anthropic", operation: "outreach-variants", model, inputTokens: msg.usage?.input_tokens ?? 0, outputTokens: msg.usage?.output_tokens ?? 0 });
  if (msg.stop_reason === "refusal") return { status: "refused", variants: [] };
  const block = msg.content.find((b) => b.type === "text");
  if (!block || block.type !== "text") return { status: "failed", variants: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.text);
  } catch {
    return { status: "failed", variants: [] };
  }
  const list = (parsed as { variants?: unknown })?.variants;
  if (!Array.isArray(list)) return { status: "failed", variants: [] };
  const variants = list
    .filter((v): v is { subject?: unknown; body: string } => Boolean(v) && typeof (v as { body?: unknown }).body === "string")
    .map((v) => ({ subject: typeof v.subject === "string" && v.subject.trim() ? v.subject.trim() : null, body: v.body.replace(/\r\n/g, "\n").trim() }));
  return { status: "ok", variants };
};

/** Never throws: a failure is "no AI variations", and the templates still stand. */
export async function writeVariants(req: AiRequest): Promise<AiResult & { note: string | null }> {
  if (inFlight >= MAX_IN_FLIGHT) return { status: "failed", variants: [], note: "The AI writer is busy — try again in a moment." };
  inFlight++;
  try {
    const r = await (injected ?? realWriter)(req);
    return { ...r, note: r.status === "refused" ? "The AI writer declined this one." : r.status === "failed" ? "The AI writer returned nothing usable." : null };
  } catch (e) {
    console.error("[outreach] AI variations failed:", String((e as Error)?.message ?? e).slice(0, 200));
    return { status: "failed", variants: [], note: "The AI writer couldn't be reached." };
  } finally {
    inFlight--;
  }
}
