/**
 * POST /api/v1/corrections.
 *
 * A human overrides one label on one session. We record the correction (it becomes a few-shot
 * example for the org's future classify calls — see lib/classify/service.ts) and apply it to the
 * session row; a work_relatedness correction also stamps `work_basis = 'correction'` so attribution
 * knows a person, not a model, decided.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { DEFAULT_TAXONOMY, type Taxonomy } from "@metermark/core/classify";
import type { CorrectionRequest } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import type { Principal } from "@/lib/auth/request";
import { loadTaxonomyContext } from "@/lib/classify/service";
import { publishedDimensions } from "@/lib/taxonomy/service";
import type { Labels } from "@metermark/core/dimensions";
import { HttpError } from "@/lib/http";

export const correctionRequestSchema = z.object({
  session_id: z.string().min(1).max(256),
  field: z.union([z.enum(["intent", "work_relatedness"]), z.string().regex(/^label:[a-z][a-z0-9_]{0,31}$/)]),
  value: z.string().min(1).max(72),
  note: z.string().max(500).nullable().optional().transform((v) => v ?? null),
});

export interface CorrectionResult {
  id: number;
  session_id: string;
  field: CorrectionRequest["field"];
  old_value: string | null;
  new_value: string;
}

const WORK_VALUES = new Set(["work", "personal", "unattributed"]);

function intentLabels(t: Taxonomy): Set<string> {
  return new Set(t.intents.map((i) => i.label));
}

export async function correctForOrg(principal: Principal, input: unknown): Promise<CorrectionResult> {
  const req = correctionRequestSchema.parse(input) as CorrectionRequest;
  const db = getDb();
  const { sessions, corrections } = schema;

  // The value must be a label the org actually uses — otherwise a typo becomes a new category.
  const dimKey = req.field.startsWith("label:") ? req.field.slice(6) : null;
  if (dimKey) {
    const dim = (await publishedDimensions(principal.orgId)).dimensions.find((d) => d.key === dimKey);
    if (!dim) throw new HttpError(422, "invalid_request", "field names a dimension this org has not published", { issues: [{ path: "field", code: "invalid_value" }] });
    if (req.value !== "unassigned" && !dim.values.some((v) => v.key === req.value)) throw new HttpError(422, "invalid_request", "value is not a value of that dimension", { issues: [{ path: "value", code: "invalid_value" }] });
  } else if (req.field === "work_relatedness") {
    if (!WORK_VALUES.has(req.value)) throw new HttpError(422, "invalid_request", "value is not a work_relatedness label", { issues: [{ path: "value", code: "invalid_value" }] });
  } else {
    const { taxonomy } = await loadTaxonomyContext(principal.orgId).catch(() => ({ taxonomy: DEFAULT_TAXONOMY }));
    if (!intentLabels(taxonomy).has(req.value)) throw new HttpError(422, "invalid_request", "value is not an intent in this org's taxonomy", { issues: [{ path: "value", code: "invalid_value" }] });
  }

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ intent: sessions.intent, work: sessions.workRelatedness, labels: sessions.labels })
      .from(sessions)
      .where(and(eq(sessions.orgId, principal.orgId), eq(sessions.sessionId, req.session_id)))
      .for("update");
    if (!row) throw new HttpError(404, "not_found", "session not found");

    const prevLabels = (row.labels ?? {}) as Labels;
    const oldValue = dimKey ? prevLabels[dimKey]?.v ?? null : req.field === "intent" ? row.intent : row.work;
    const [c] = await tx
      .insert(corrections)
      .values({ orgId: principal.orgId, sessionId: req.session_id, field: req.field, oldValue, newValue: req.value, note: req.note, createdBy: principal.userId })
      .returning({ id: corrections.id });

    // A dimension correction is stamped `correction`: the upload merge and every later publish keep it (lib/sessions/service.ts).
    const patch = dimKey
      ? { labels: { ...prevLabels, [dimKey]: { v: req.value === "unassigned" ? null : req.value, m: "correction" as const, c: 1 } } }
      : req.field === "intent"
      ? { intent: req.value }
      : { workRelatedness: req.value, workBasis: "correction", workConfidence: 1 };
    await tx.update(sessions).set(patch).where(and(eq(sessions.orgId, principal.orgId), eq(sessions.sessionId, req.session_id)));

    return { id: c.id, session_id: req.session_id, field: req.field, old_value: oldValue, new_value: req.value };
  });
}
