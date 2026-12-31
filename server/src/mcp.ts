import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { findTemplate, templates, type ClaimTemplate } from "./knowledge";

const CLAIM_TYPES = ["dental", "optics", "paramedical", "consultation", "other"] as const;

const INSTRUCTIONS = `InsurAgent: what Israeli health and dental insurers require for a private reimbursement claim.
Read-only knowledge. It never sees the user's documents or personal details, and it does not submit anything.
- Call list_supported_claims first if unsure which insurer key to use.
- Ask only for the documents get_claim_requirements marks as required; optional items apply only when their stated condition holds.
- If a tool says the insurer is unknown, tell the user you don't have a verified list. Do not invent requirements.
- Lists with verified: false come from the insurer's official forms and site but were not yet tested in a real submission; say so.
- The user submits the claim themselves. Content is in Hebrew; answer in the user's language.`;

// The app's own cover page is never something an insurer asks for.
const APP_ONLY_KEYS = new Set(["claim_form"]);

function resolveInsurer(input: string): string | undefined {
  const q = input.trim().toLowerCase();
  const named = templates.filter((t) => t.insurer_key !== "*");
  return (
    named.find((t) => t.insurer_key === q)?.insurer_key ??
    (q.length < 2 ? undefined : named.find((t) => t.insurer && (t.insurer.includes(q) || q.includes(t.insurer)))?.insurer_key)
  );
}

function lookup(insurer: string, claimType: string): { template: ClaimTemplate } | { error: string } {
  const key = resolveInsurer(insurer);
  const template = key && findTemplate(key, claimType);
  if (template) return { template };
  return {
    error: key
      ? `No verified list for ${insurer} / ${claimType}. Do not guess; the user should check the insurer's site or call them.`
      : `Unknown insurer "${insurer}". Call list_supported_claims for the insurers covered. Do not guess requirements.`,
  };
}

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function failure(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const lookupArgs = {
  insurer: z.string().min(1).describe('Insurer key from list_supported_claims (e.g. "menora") or its Hebrew name'),
  claim_type: z.enum(CLAIM_TYPES).describe("Kind of claim"),
};

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "insuragent", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "list_supported_claims",
    {
      title: "Insurers and claim types covered",
      description: "Lists the Israeli insurers and claim types InsurAgent has a document checklist for, and whether each was verified in a real submission.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      json(
        templates
          .filter((t) => t.insurer_key !== "*")
          .map((t) => ({
            insurer_key: t.insurer_key,
            insurer: t.insurer,
            claim_type: t.claim_type === "*" ? "any non-dental (general medical reimbursement)" : t.claim_type,
            verified: t.verified,
            has_form_guide: Boolean(t.form_guide),
          })),
      ),
  );

  server.registerTool(
    "get_claim_requirements",
    {
      title: "Documents an insurer requires",
      description:
        "Returns exactly which documents an Israeli insurer requires for a reimbursement claim (required vs. conditional), and how and where to submit.",
      inputSchema: lookupArgs,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ insurer, claim_type }) => {
      const found = lookup(insurer, claim_type);
      if ("error" in found) return failure(found.error);
      const t = found.template;
      return json({
        insurer: t.insurer,
        list: t.title,
        general_list: t.claim_type === "*" && claim_type !== "other",
        verified: t.verified,
        verification_note: t.verification_note,
        required: t.requirements.filter((r) => r.required !== false && !APP_ONLY_KEYS.has(r.key)).map(({ key, title, description }) => ({ key, title, description })),
        only_if_condition_applies: t.requirements.filter((r) => r.required === false && !APP_ONLY_KEYS.has(r.key)).map(({ key, title, description }) => ({ key, title, description })),
        submission: { online_url: t.submission.url ?? null, email: t.submission.email, instructions: t.submission.instructions },
        has_form_guide: Boolean(t.form_guide),
      });
    },
  );

  server.registerTool(
    "get_insurer_form_guide",
    {
      title: "Field-by-field guide to the insurer's claim form",
      description:
        "Walks through the insurer's own claim form page by page and field by field, so the user can be told exactly what to type (e.g. treatment type lists, tooth ranges, splitting amounts to match the receipt).",
      inputSchema: lookupArgs,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ insurer, claim_type }) => {
      const found = lookup(insurer, claim_type);
      if ("error" in found) return failure(found.error);
      const t = found.template;
      if (!t.form_guide) return failure(`No form guide yet for ${t.insurer} / ${claim_type}. Use get_claim_requirements and the insurer's instructions.`);
      return json({ insurer: t.insurer, verified: t.verified, form_url: t.submission.url ?? null, form_guide: t.form_guide });
    },
  );

  return server;
}

/** Stateless Streamable HTTP: a fresh server per request, so it runs on any number of function instances. */
export async function handleMcp(req: Request): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = createMcpServer();
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    void server.close();
  }
}
