import fs from "node:fs";
import path from "node:path";

export interface RequirementTemplate {
  key: string;
  title: string;
  description: string;
  needs_signature?: boolean;
  required?: boolean;
}

export interface ClaimTemplate {
  id: string;
  insurer: string | null;
  insurer_key: string;
  claim_type: string;
  title: string;
  verified: boolean;
  verification_note: string;
  /** url: where the user submits online (the app shows it as a button). */
  submission: { email: string | null; url?: string; instructions: string };
  /** Field-by-field walkthrough of the insurer's own claim form, so the agent can prepare exactly what to type. */
  form_guide?: string;
  requirements: RequirementTemplate[];
}

const KNOWLEDGE_DIR = path.resolve("knowledge");

export const templates: ClaimTemplate[] = fs
  .readdirSync(KNOWLEDGE_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(fs.readFileSync(path.join(KNOWLEDGE_DIR, f), "utf8")) as ClaimTemplate);

/**
 * The insurer's template for this claim type, else the insurer's general one (claim_type "*").
 * Dental claims go on their own insurer forms, so they never fall back to the general list.
 */
export function findTemplate(insurerKey: string, claimType: string): ClaimTemplate | undefined {
  return (
    templates.find((t) => t.insurer_key === insurerKey && t.claim_type === claimType) ??
    (claimType === "dental" ? undefined : templates.find((t) => t.insurer_key === insurerKey && t.claim_type === "*"))
  );
}

export function templateById(id: string): ClaimTemplate | undefined {
  return templates.find((t) => t.id === id);
}
