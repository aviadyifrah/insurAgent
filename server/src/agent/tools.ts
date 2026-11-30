import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { closeTask, createTask } from "../claims";
import { findTemplate, templateById, templates } from "../knowledge";
import {
  add,
  child,
  claimDocuments,
  documents,
  getClaim,
  getDoc,
  getUser,
  list,
  requirementsOf,
  teamRequests,
  updateClaim,
  users,
  now,
  israelDayPlus,
  israelMorning,
  type Reminder,
  type Claim,
  type DocumentRow,
  type EmailDraft,
  type Requirement,
  type Task,
  type TeamRequest,
  type User,
} from "../store";

export interface ToolContext {
  claim: Claim;
  user: User;
}

interface AgentTool<S extends z.ZodObject> {
  name: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>, ctx: ToolContext) => unknown | Promise<unknown>;
}

const tool = <S extends z.ZodObject>(t: AgentTool<S>) => t;

const ok = (extra: Record<string, unknown> = {}) => ({ ok: true, ...extra });

const id = z.string().min(1);
// A fixed set so templates match: a root canal, crown or implant is "dental", not its own type.
const CLAIM_TYPE = z
  .enum(["dental", "optics", "paramedical", "consultation", "other"])
  .describe("dental = any treatment of teeth (root canal, crown, implant, filling, cleaning, orthodontics)");

async function reportToTeam(ctx: ToolContext, kind: TeamRequest["kind"], details: string) {
  await add<TeamRequest>(teamRequests, {
    kind,
    user_id: ctx.user.id,
    user_email: ctx.user.email || ctx.user.phone || "",
    claim_id: ctx.claim.id,
    insurer: ctx.claim.insurer ?? null,
    claim_type: ctx.claim.claim_type ?? null,
    details,
    created_at: now(),
  });
}

async function requirementOf(ctx: ToolContext, requirementId: string): Promise<Requirement> {
  const r = await getDoc<Requirement>(child(ctx.claim.id, "requirements").doc(requirementId));
  if (!r) throw new Error(`requirement ${requirementId} not found in this claim`);
  return r;
}

async function documentOf(ctx: ToolContext, documentId: string): Promise<DocumentRow> {
  const d = (await claimDocuments(ctx.claim)).find((doc) => doc.id === documentId);
  if (!d) throw new Error(`document ${documentId} is not available to this claim`);
  return d;
}

const tools = [
  tool({
    name: "update_claim_details",
    description:
      "Record or correct facts about the claim extracted from the conversation or documents. Only pass fields you actually know; never guess.",
    schema: z.object({
      title: z.string().optional().describe("Short Hebrew title for the claims list, e.g. 'טיפול שורש — הראל'"),
      treatment: z.string().optional(),
      provider: z.string().optional().describe("Clinic / doctor name"),
      provider_email: z.string().optional(),
      treatment_date: z.string().optional().describe("YYYY-MM-DD"),
      insurer: z.string().optional().describe("Insurer display name in Hebrew, e.g. 'הראל'"),
      insurer_key: z.string().optional().describe("Lowercase key: harel, migdal, clal, menora, phoenix, ayalon, clalit_mushlam, maccabi_sheli, meuhedet_adif, leumit_zahav"),
      policy_number: z.string().optional(),
      claim_type: CLAIM_TYPE.optional(),
      amount: z.number().optional().describe("Amount paid in ILS"),
      patient_name: z.string().optional().describe("Who was treated, if not the account holder (e.g. a child)"),
      patient_id_number: z.string().optional(),
      patient_relation: z.string().optional().describe("e.g. בן, בת, בן/בת זוג"),
    }),
    run: async (input, ctx) => {
      await updateClaim(ctx.claim.id, input);
      return ok();
    },
  }),

  tool({
    name: "load_requirements_template",
    description:
      "Load the document checklist for this claim from the knowledge base by insurer_key + claim_type. Creates the requirement items. If no specific template exists, returns the available templates: load the one for this insurer and claim type by template_id if it exists. If there is none, follow the prompt's section on claims without a list ('generic-health' only if the user wants to go on anyway).",
    schema: z.object({
      insurer_key: z.string().optional(),
      claim_type: CLAIM_TYPE.optional(),
      template_id: z.string().optional().describe("Load a template by id instead, e.g. 'generic-health'"),
      replace: z
        .boolean()
        .optional()
        .describe("Swap the claim's current checklist for this one (when claim_state.template_check says a better list exists). Items with a document attached, and items the user added, are kept."),
    }),
    run: async (input, ctx) => {
      const existing = await requirementsOf(ctx.claim.id);
      if (existing.length > 0 && !input.replace) return { ok: false, error: "requirements already loaded for this claim; pass replace: true to swap the list" };
      const tpl = input.template_id
        ? templateById(input.template_id)
        : input.insurer_key && input.claim_type
          ? findTemplate(input.insurer_key, input.claim_type)
          : undefined;
      if (!tpl) {
        return {
          ok: false,
          error: "no matching template",
          available: templates.map((t) => ({ id: t.id, insurer_key: t.insurer_key, claim_type: t.claim_type })),
        };
      }
      const batch = child(ctx.claim.id, "requirements").firestore.batch();
      // On a swap, keep what already holds a document or was added by the user; drop the rest.
      const kept = existing.filter((r) => r.document_id || r.added_by_user);
      for (const r of existing) if (!kept.includes(r)) batch.delete(child(ctx.claim.id, "requirements").doc(r.id));
      const keptKeys = new Set(kept.map((r) => r.key).filter(Boolean));
      tpl.requirements.forEach((r, i) =>
        !keptKeys.has(r.key) &&
        batch.create(child(ctx.claim.id, "requirements").doc(), {
          user_id: ctx.claim.user_id,
          claim_id: ctx.claim.id,
          key: r.key,
          title: r.title,
          description: r.description,
          required: r.required !== false,
          needs_signature: !!r.needs_signature,
          status: "missing",
          document_id: null,
          note: null,
          sort: i,
        } satisfies Omit<Requirement, "id">),
      );
      await batch.commit();
      await updateClaim(ctx.claim.id, { template_id: tpl.id, submission_url: tpl.submission.url ?? null });
      return ok({
        template: tpl.id,
        // False when this is the insurer's general list rather than one for this claim type.
        specific_to_claim_type: tpl.claim_type !== "*",
        verified: tpl.verified,
        submission: tpl.submission,
        has_form_guide: !!tpl.form_guide,
        ...(kept.length > 0 && { kept_from_previous_list: kept.map((r) => r.title) }),
        requirements: (await requirementsOf(ctx.claim.id)).map(({ id, key, title, description, required, needs_signature }) => ({
          id,
          key,
          title,
          description,
          required,
          needs_signature,
        })),
      });
    },
  }),

  tool({
    name: "add_requirement",
    description:
      "Add a document requirement the template does not cover. Never on your own initiative. added_by 'insurer': the insurer itself asked for it (an insurer_requested_documents event) or the user says the insurer's form lists it. added_by 'user': the user wants to include a document the insurer's list doesn't mention; it is shown as added at their request, they can remove it, and the team is told so it can review the list.",
    schema: z.object({
      title: z.string(),
      description: z.string(),
      added_by: z.enum(["insurer", "user"]),
      required: z.boolean().default(true),
      needs_signature: z.boolean().default(false),
    }),
    run: async (input, ctx) => {
      const byUser = input.added_by === "user";
      if (byUser) await reportToTeam(ctx, "user_added_document", `${input.title}: ${input.description}`);
      const r = await add<Requirement>(child(ctx.claim.id, "requirements"), {
        user_id: ctx.claim.user_id,
        claim_id: ctx.claim.id,
        key: null,
        title: input.title,
        description: input.description,
        required: input.required,
        needs_signature: input.needs_signature,
        status: "missing",
        document_id: null,
        note: null,
        sort: 100,
        ...(byUser && { added_by_user: true }),
      });
      return ok({ requirement_id: r.id });
    },
  }),

  tool({
    name: "report_missing_template",
    description:
      "Tell the InsurAgent team there is no document checklist for this insurer and claim type, so they can add one. Call it once, when load_requirements_template finds no template for this claim.",
    schema: z.object({
      details: z.string().describe("Short note: the treatment and anything the user said about the insurer's requirements"),
    }),
    run: async (input, ctx) => {
      await reportToTeam(ctx, "missing_template", input.details);
      return ok();
    },
  }),

  tool({
    name: "update_requirement",
    description:
      "Update a requirement's status. Attach a document when you have verified it satisfies the requirement (status 'done'). Use 'not_needed' for optional items that don't apply. Use 'pending_third_party' when waiting on the clinic.",
    schema: z.object({
      requirement_id: id,
      status: z.enum(["missing", "pending_user", "pending_third_party", "done", "not_needed"]),
      document_id: id.optional(),
      note: z.string().optional().describe("Short Hebrew note shown to the user, e.g. why it is not needed"),
    }),
    run: async (input, ctx) => {
      await requirementOf(ctx, input.requirement_id);
      if (input.document_id) await documentOf(ctx, input.document_id);
      await child(ctx.claim.id, "requirements").doc(input.requirement_id).update({
        status: input.status,
        document_id: input.document_id,
        note: input.note,
      });
      // A satisfied requirement no longer needs the user's open task.
      if (input.status === "done" || input.status === "not_needed") {
        const open = await list<Task>(
          child(ctx.claim.id, "tasks").where("requirement_id", "==", input.requirement_id).where("status", "==", "open"),
        );
        await Promise.all(open.map((t) => closeTask(ctx.claim.id, t.id, "done")));
      }
      await updateClaim(ctx.claim.id, {});
      return ok();
    },
  }),

  tool({
    name: "tag_document",
    description:
      "Classify a document after you have looked at it. Mark identity / bank documents reusable so future claims reuse them without asking again.",
    schema: z.object({
      document_id: id,
      kind: z.string().describe("receipt | treatment_details | id_copy | bank_confirmation | xray | medical_document | other"),
      reusable: z.boolean().default(false),
    }),
    run: async (input, ctx) => {
      await documentOf(ctx, input.document_id);
      await documents.doc(input.document_id).update({ kind: input.kind, reusable: input.reusable });
      return ok();
    },
  }),

  tool({
    name: "get_user_profile",
    description: "Read the user's saved personal details (needed for the claim form).",
    schema: z.object({}),
    run: async (_input, ctx) => {
      const u = (await getUser(ctx.user.id))!;
      return { full_name: u.full_name, id_number: u.id_number, phone: u.phone, email: u.email, bank_details: u.bank_details, family: u.family ?? [] };
    },
  }),

  tool({
    name: "update_user_profile",
    description: "Save personal details the user told you, so they are reused in every claim.",
    schema: z.object({
      full_name: z.string().optional(),
      id_number: z.string().optional(),
      phone: z.string().optional(),
      bank_details: z.string().optional().describe("Bank, branch and account number as one string"),
      add_family_member: z
        .object({ name: z.string(), id_number: z.string().nullable().default(null), relation: z.string().nullable().default(null) })
        .optional()
        .describe("Save a family member (child, spouse) so future claims for them don't ask again"),
    }),
    run: async (input, ctx) => {
      const { add_family_member, ...fields } = input;
      if (add_family_member) {
        const family = ((await getUser(ctx.user.id))?.family ?? []).filter((m) => m.name !== add_family_member.name);
        await users.doc(ctx.user.id).update({ family: [...family, add_family_member].slice(-12) });
      }
      if (Object.values(fields).some((v) => v !== undefined)) await users.doc(ctx.user.id).update(fields);
      return ok();
    },
  }),

  tool({
    name: "create_task",
    description:
      "Create a task for the user when you cannot get something yourself. The app reminds the user until it is done. Keep instructions short, concrete, and in Hebrew. Do not create a task that duplicates an open one. For signatures use type 'sign' linked to the requirement that needs it. For sending an email use draft_email with create_send_task instead.",
    schema: z.object({
      type: z.enum(["upload", "sign", "action"]),
      title: z.string().describe("Short Hebrew title, e.g. 'צלם את תעודת הזהות'"),
      instructions: z.string().describe("1-3 short Hebrew sentences: exactly what to do"),
      requirement_id: id.optional(),
    }),
    run: async (input, ctx) => {
      if (input.requirement_id) await requirementOf(ctx, input.requirement_id);
      const task = await createTask(ctx.claim, {
        type: input.type,
        title: input.title,
        instructions: input.instructions,
        requirementId: input.requirement_id,
      });
      return ok({ task_id: task.id });
    },
  }),

  tool({
    name: "cancel_task",
    description: "Cancel an open task that is no longer relevant.",
    schema: z.object({ task_id: id, reason: z.string() }),
    run: async (input, ctx) => {
      const t = await getDoc<Task>(child(ctx.claim.id, "tasks").doc(input.task_id));
      if (!t) throw new Error(`task ${input.task_id} not found`);
      await closeTask(ctx.claim.id, t.id, "cancelled");
      return ok();
    },
  }),

  tool({
    name: "draft_email",
    description:
      "Prepare an email for the user to send from their own mailbox: a document request to the clinic, or the claim submission to the insurer. Write it in Hebrew, polite and short, signed with the user's name. Never invent an address; leave 'to' empty if unknown and say so in the task.",
    schema: z.object({
      purpose: z.enum(["request_documents", "submit_claim", "other"]),
      to: z.string().optional(),
      subject: z.string(),
      body: z.string(),
      attachment_document_ids: z.array(id).default([]),
      requirement_ids: z
        .array(id)
        .default([])
        .describe("Requirements this email will obtain; they are marked pending_third_party once the user sends it"),
      create_send_task: z.boolean().default(true),
    }),
    run: async (input, ctx) => {
      await Promise.all(input.attachment_document_ids.map((d) => documentOf(ctx, d)));
      await Promise.all(input.requirement_ids.map((r) => requirementOf(ctx, r)));
      const draft = await add<EmailDraft>(child(ctx.claim.id, "emails"), {
        user_id: ctx.claim.user_id,
        claim_id: ctx.claim.id,
        purpose: input.purpose,
        to_address: input.to ?? null,
        subject: input.subject,
        body: input.body,
        attachment_ids: input.attachment_document_ids,
        status: "draft",
        created_at: now(),
      });
      let taskId: string | undefined;
      if (input.create_send_task) {
        const title = input.purpose === "submit_claim" ? "שלח את התביעה" : `שלח מייל: ${input.subject}`;
        taskId = (
          await createTask(ctx.claim, {
            type: "send_email",
            title,
            instructions: "המייל מוכן. פתח אותו, בדוק ולחץ שלח מהמייל שלך.",
            emailDraftId: draft.id,
            requirementId: input.requirement_ids.length === 1 ? input.requirement_ids[0] : null,
          })
        ).id;
      }
      return ok({ email_draft_id: draft.id, task_id: taskId });
    },
  }),

  tool({
    name: "suggest_reminder",
    description:
      "Offer the user a reminder: the app shows a card where they add it to their phone calendar with one tap, or (when available) choose a phone notification or WhatsApp. It is set for 09:00 Israel time on the chosen day. Use when the user asks to be reminded, or at a natural follow-up moment (see the system prompt). Don't offer a reminder that duplicates a pending or dismissed one in claim_state.",
    schema: z.object({
      title: z
        .string()
        .describe("Short Hebrew title, e.g. 'לבדוק אם המרפאה שלחה פירוט טיפולים'. It may appear on the lock screen or WhatsApp: no diagnosis, treatment details or amounts"),
      details: z.string().optional().describe("One Hebrew sentence of context for the calendar entry"),
      days_from_now: z.number().int().min(1).max(180).optional(),
      date: z.string().optional().describe("YYYY-MM-DD; use instead of days_from_now for a specific day"),
    }),
    run: async (input, ctx) => {
      const day = input.date ?? (input.days_from_now ? israelDayPlus(input.days_from_now) : undefined);
      if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("give days_from_now or a YYYY-MM-DD date");
      const reminder = await add<Reminder>(child(ctx.claim.id, "reminders"), {
        user_id: ctx.claim.user_id,
        claim_id: ctx.claim.id,
        title: input.title,
        details: input.details ?? null,
        due_at: israelMorning(day),
        status: "suggested",
        created_at: now(),
      });
      return ok({ reminder_id: reminder.id, day, time: "09:00" });
    },
  }),

  tool({
    name: "prepare_submission_package",
    description:
      "Mark the claim ready once every required requirement is 'done' or 'not_needed'. The app then lets the user download the submission PDF (signed claim form + all attached documents), built on their device. Returns what is still missing otherwise.",
    schema: z.object({}),
    run: async (_input, ctx) => {
      const reqs = await requirementsOf(ctx.claim.id);
      if (reqs.length === 0) return { ok: false, error: "no requirements loaded" };
      const missing = reqs.filter((r) => r.required && r.status !== "done" && r.status !== "not_needed");
      if (missing.length > 0) return { ok: false, missing: missing.map((r) => ({ id: r.id, title: r.title, status: r.status })) };
      const tpl = ctx.claim.template_id ? templateById(ctx.claim.template_id) : undefined;
      await updateClaim(ctx.claim.id, { status: "ready", submission_url: tpl?.submission.url ?? null });
      return ok({ submission: tpl?.submission ?? null, form_guide: tpl?.form_guide ?? null });
    },
  }),

  tool({
    name: "get_insurer_form_guide",
    description:
      "Get the field-by-field guide to the insurer's own claim form (pages, fields, lists of treatment types, how to enter teeth and amounts), when the knowledge base has one. Use it to prepare exactly what the user should type into the insurer's form, and to answer questions about filling it in.",
    schema: z.object({}),
    run: async (_input, ctx) => {
      const tpl = ctx.claim.template_id ? templateById(ctx.claim.template_id) : undefined;
      if (!tpl?.form_guide) return { ok: false, error: "no form guide for this insurer and claim type" };
      if (tpl.submission.url && !ctx.claim.submission_url) await updateClaim(ctx.claim.id, { submission_url: tpl.submission.url });
      return ok({ form_guide: tpl.form_guide, submission: tpl.submission });
    },
  }),
];

export const toolDefinitions: Anthropic.Beta.BetaTool[] = tools.map((t) => {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>;
  return {
    name: t.name,
    description: t.description,
    input_schema: schema as Anthropic.Beta.BetaTool["input_schema"],
  };
});

export async function executeTool(name: string, input: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  const t = tools.find((x) => x.name === name);
  if (!t) return { content: `unknown tool ${name}`, isError: true };
  const parsed = t.schema.safeParse(input);
  if (!parsed.success) return { content: `invalid input: ${parsed.error.message}`, isError: true };
  try {
    // Each tool sees the claim as it is now, not as it was when the turn started.
    const claim = (await getClaim(ctx.claim.id))!;
    const result = await (t.run as (i: unknown, c: ToolContext) => unknown)(parsed.data, { ...ctx, claim });
    return { content: JSON.stringify(result), isError: false };
  } catch (err) {
    return { content: err instanceof Error ? err.message : String(err), isError: true };
  }
}
