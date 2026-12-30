/**
 * Copyright (C) 2026 by Mikro SRL. MIT License.
 */
import { z } from "zod/v4";
import { paymentFrequencyEnum } from "./loan.js";
import { safeOptionalDate } from "./dates.js";
import { MAX_ATTACHMENT_SIZE_BYTES } from "./accounting.js";
import {
  PROVINCES,
  MARITAL_STATUSES,
  drPhoneDigits,
  type MaritalStatus
} from "./applicationForm.js";
import { rejectionReasonEnum } from "./applicationReview.js";
import { isMapUrl } from "./mapUrl.js";

/**
 * Public loan-application (solicitud) intake.
 *
 * The website form posts English field keys that match our stable columns 1:1,
 * plus a handful of fields that live only in `rawData` (spouse, reference,
 * housing, extended business detail). The form streams partial autosaves and a
 * final submit under one `sessionId`. Values arrive as the form's formatted
 * display strings (e.g. requestedAmount "50,000", requestedTermWeeks "18
 * semanas", phone "(829) 871-7987"), so normalization parses rather than
 * translates. Everything is best-effort and lenient: a partial submission
 * missing most fields still normalizes (missing -> null).
 */

// Content fields promoted to stable columns.
const STABLE_KEYS = [
  "firstName",
  "lastName",
  "phone",
  "idNumber",
  "dateOfBirth",
  "maritalStatus",
  "businessType",
  "businessName",
  "requestedAmount",
  "purpose",
  "requestedTermWeeks",
  "province",
  "homeAddress"
] as const;

// Content fields kept only in `rawData`.
const RAW_ONLY_KEYS = [
  "businessAge",
  "monthlySales",
  "locationType",
  "formalization",
  "employeeCount",
  "businessPhone",
  "spouseName",
  "spousePhone",
  "referenceName",
  "referencePhone",
  "housingType",
  "residenceTime",
  "addressReference"
] as const;

const ALL_CONTENT_KEYS = [...STABLE_KEYS, ...RAW_ONLY_KEYS] as const;

/**
 * Meta tracking fields the form sends alongside the answers. They describe the
 * visit, not the applicant, and exist only so the server can send Meta the same
 * `Lead` the browser sends (see `metaConversions` in config).
 *
 * They are declared here rather than left to `.loose()` on purpose: unknown keys
 * fall through into `rawData` and get persisted with the application, and
 * tracking cookies have no business in a stored loan application. Declaring them
 * lets `normalizeApplication` strip them instead.
 */
const TRACKING_KEYS = ["eventId", "fbp", "fbc", "eventSourceUrl"] as const;

/**
 * Which ad produced the visit. Meta substitutes these into the landing URL at
 * click time (`ad_id={{ad.id}}&ad_name={{ad.name}}&…`) and the site forwards
 * them with the submission.
 *
 * Unlike TRACKING_KEYS above, these ARE persisted: the ids become columns on the
 * application (the join key for reporting lead quality per ad) and the names
 * feed the local ad catalog. They are still stripped from `rawData`, which holds
 * the applicant's answers — an ad id is not one.
 */
const ATTRIBUTION_KEYS = [
  "adId",
  "adsetId",
  "campaignId",
  "adName",
  "adsetName",
  "campaignName"
] as const;

/**
 * Lenient schema for the incoming form payload. All content fields are optional
 * strings (partials send only a few); only `sessionId` is required since it is
 * the upsert key.
 */
export const applicationPayloadSchema = z
  .object({
    sessionId: z.string().min(1, "sessionId is required"),
    partial: z.boolean().optional(),
    lastSection: z.string().optional(),
    ...Object.fromEntries(ALL_CONTENT_KEYS.map((k) => [k, z.string().optional()])),
    // Nullish, not just optional: the site sends `fbp`/`fbc` as null when the
    // browser has no Meta cookie (most visitors have no `_fbc`, which is only set
    // after an ad click with fbclid). Rejecting null here once dropped every such
    // FINAL submission as an "invalid payload" while still answering "ok".
    ...Object.fromEntries(TRACKING_KEYS.map((k) => [k, z.string().nullish()])),
    ...Object.fromEntries(ATTRIBUTION_KEYS.map((k) => [k, z.string().optional()]))
  })
  // Tolerate fields we don't know about yet (form drift) — they still land in rawData.
  .loose();

/** The Meta tracking keys, exported so the server and tests share one list. */
export const APPLICATION_TRACKING_KEYS = TRACKING_KEYS;

/** The ad-attribution keys, exported so the site, server and tests share one list. */
export const APPLICATION_ATTRIBUTION_KEYS = ATTRIBUTION_KEYS;

/** Meta tracking context for one submission. Absent fields are null, never "". */
export interface ApplicationTracking {
  eventId: string | null;
  fbp: string | null;
  fbc: string | null;
  eventSourceUrl: string | null;
}

/**
 * Which ad produced one submission. All null for organic and direct traffic,
 * which stays the common case.
 */
export interface ApplicationAttribution {
  adId: string | null;
  adsetId: string | null;
  campaignId: string | null;
  adName: string | null;
  adsetName: string | null;
  campaignName: string | null;
}

export type ApplicationPayload = z.infer<typeof applicationPayloadSchema>;

/** Stable, typed fields extracted from a submission. */
export interface NormalizedApplicationFields {
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  idNumber: string | null;
  dateOfBirth: Date | null;
  maritalStatus: MaritalStatus | null;
  businessType: string | null;
  businessName: string | null;
  requestedAmount: number | null;
  purpose: string | null;
  requestedTermWeeks: number | null;
  province: string | null;
  homeAddress: string | null;
}

/** A marital status code, as stored on the application. */
export const maritalStatusEnum = z.enum(MARITAL_STATUSES);

/** Result of normalizing a payload: stable fields + the full content as rawData. */
export interface NormalizedApplication extends NormalizedApplicationFields {
  sessionId: string;
  partial: boolean;
  lastSection: string | null;
  rawData: Record<string, unknown>;
  /**
   * Which ad produced the visit, when the submission carried the parameters.
   * Absent for every non-form path (José, CSV backfill, dashboard entry), which
   * is why it is optional rather than an all-null object.
   */
  attribution?: ApplicationAttribution;
}

// ---- parse helpers (lenient: return null rather than throw) ----

function trimToNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

/** "50,000" / "RD$ 50,000" -> 50000; empty/invalid -> null. */
function parseCurrency(v: unknown): number | null {
  const s = trimToNull(v);
  if (!s) return null;
  const digits = s.replace(/[^\d]/g, "");
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
}

/** "18 semanas" -> 18; empty/invalid -> null. */
function parseTermWeeks(v: unknown): number | null {
  const s = trimToNull(v);
  if (!s) return null;
  const m = s.match(/\d+/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

/**
 * "(829) 871-7987" -> "+18298717987". Non-throwing. A typed number must be
 * Dominican (see `drPhoneDigits`), so an impossible "+11…" phone is never
 * stored (issue #301).
 *
 * A number already in international form ("+17852264391") is kept when it is
 * a possible one: the WhatsApp sender's own number, which the Flow and José
 * pass in, or a phone stored earlier and re-normalized on every save. Dropping
 * those would detach the application from the person writing. NANP numbers
 * still need an area code starting 2–9, so "+11809392630" stays rejected.
 */
function parsePhone(v: unknown): string | null {
  const s = trimToNull(v);
  if (!s) return null;
  const dr = drPhoneDigits(s);
  if (dr) return `+1${dr}`;
  const compact = s.replace(/[\s().-]/g, "");
  if (!/^\+\d{8,15}$/.test(compact)) return null;
  const digits = compact.slice(1);
  if (digits.startsWith("1")) return /^1[2-9]\d{9}$/.test(digits) ? `+${digits}` : null;
  return `+${digits}`;
}

/** ISO date string ("2004-06-18") -> Date; empty/invalid -> null. */
function parseDate(v: unknown): Date | null {
  const s = trimToNull(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Parse a validated form payload into stable typed fields + a rawData buffer.
 * Pure (no DB). Reusable by the optional CSV backfill.
 */
export function normalizeApplication(payload: ApplicationPayload): NormalizedApplication {
  const raw = payload as Record<string, unknown>;

  // rawData keeps every content field provided (and any unknown extras), as sent.
  // Meta tracking fields are dropped entirely: they describe the visit, not the
  // applicant, and must not be persisted with the application. Ad-attribution
  // fields are lifted out too — they are persisted, but as columns and catalog
  // rows, not as answers buried in the raw payload.
  const rawData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "sessionId" || key === "partial" || key === "lastSection") continue;
    if ((TRACKING_KEYS as readonly string[]).includes(key)) continue;
    if ((ATTRIBUTION_KEYS as readonly string[]).includes(key)) continue;
    if (value !== undefined) rawData[key] = value;
  }

  const attribution = extractAttribution(payload);

  return {
    sessionId: payload.sessionId,
    partial: payload.partial ?? false,
    lastSection: trimToNull(payload.lastSection),
    rawData,
    // Only when the visit actually carried an ad id. An organic submission has
    // nothing to attribute, and a later autosave without the parameters must not
    // overwrite the ad an earlier section recorded.
    ...(attribution.adId ? { attribution } : {}),
    firstName: trimToNull(raw.firstName),
    lastName: trimToNull(raw.lastName),
    phone: parsePhone(raw.phone),
    idNumber: trimToNull(raw.idNumber),
    dateOfBirth: parseDate(raw.dateOfBirth),
    // Codes only; anything else (a stale form posting a label) is dropped.
    maritalStatus: maritalStatusEnum.safeParse(raw.maritalStatus).data ?? null,
    businessType: trimToNull(raw.businessType),
    businessName: trimToNull(raw.businessName),
    requestedAmount: parseCurrency(raw.requestedAmount),
    purpose: trimToNull(raw.purpose),
    requestedTermWeeks: parseTermWeeks(raw.requestedTermWeeks),
    province: trimToNull(raw.province),
    homeAddress: trimToNull(raw.homeAddress)
  };
}

/**
 * Pulls the ad-attribution fields out of a validated payload.
 *
 * Separate from `normalizeApplication` on purpose: that function's result is
 * what gets persisted, and these fields must never be. Typed accessor rather
 * than reading the payload directly because the schema builds its content keys
 * with a spread, which erases their literal types.
 */
export function extractTracking(payload: ApplicationPayload): ApplicationTracking {
  const raw = payload as Record<string, unknown>;
  return {
    eventId: trimToNull(raw.eventId),
    fbp: trimToNull(raw.fbp),
    fbc: trimToNull(raw.fbc),
    eventSourceUrl: trimToNull(raw.eventSourceUrl)
  };
}

/**
 * Pulls the ad-attribution fields out of a validated payload.
 *
 * Typed accessor for the same reason as `extractTracking`: the schema builds
 * these keys with a spread, which erases their literal types.
 */
export function extractAttribution(payload: ApplicationPayload): ApplicationAttribution {
  const raw = payload as Record<string, unknown>;
  return {
    adId: trimToNull(raw.adId),
    adsetId: trimToNull(raw.adsetId),
    campaignId: trimToNull(raw.campaignId),
    adName: trimToNull(raw.adName),
    adsetName: trimToNull(raw.adsetName),
    campaignName: trimToNull(raw.campaignName)
  };
}

/** The canonical English content keys, exported for the form + tests to share. */
export const APPLICATION_STABLE_KEYS = STABLE_KEYS;
export const APPLICATION_RAW_ONLY_KEYS = RAW_ONLY_KEYS;
export const APPLICATION_CONTENT_KEYS = ALL_CONTENT_KEYS;

/**
 * Single source of truth for the order in which José asks for missing fields.
 *
 * Ordered by knockout + scoring weight so the highest-signal questions are asked
 * first (fastest path to qualify-or-reject, least wasted back-and-forth):
 *  1. Knockouts: province (OUT_OF_ZONE), businessType (CRITICAL_BUSINESS).
 *  2. capacidad_pago (weight 30): monthlySales, requestedAmount, requestedTermWeeks.
 *  3. Identity required to create + contact the application.
 *  4. trayectoria_formalizacion (20) → arraigo (15) → red_soporte (10) → proposito (5).
 *
 * `sortByFieldPriority` orders any subset of content keys by this list; keys not
 * present here sort last (stable), so adding a content key never silently drops it.
 */
export const FIELD_PRIORITY = [
  // Knockouts first
  "province",
  "businessType",
  // capacidad_pago (highest scoring weight)
  "monthlySales",
  "requestedAmount",
  "requestedTermWeeks",
  // Identity (needed to create the application and contact the prospect)
  "firstName",
  "lastName",
  "idNumber",
  "dateOfBirth",
  "maritalStatus",
  "businessName",
  // trayectoria_formalizacion
  "businessAge",
  "formalization",
  "employeeCount",
  "locationType",
  // proposito
  "purpose",
  // arraigo_estabilidad
  "homeAddress",
  "addressReference",
  "housingType",
  "residenceTime",
  // red_soporte
  "referenceName",
  "referencePhone",
  "businessPhone",
  "spouseName",
  "spousePhone",
  // prospect phone (already known from the WhatsApp channel — ask last)
  "phone"
] as const;

const FIELD_PRIORITY_INDEX = new Map<string, number>(
  FIELD_PRIORITY.map((key, index) => [key, index])
);

/** Sort content keys by FIELD_PRIORITY; unknown keys keep their relative order at the end. */
export function sortByFieldPriority(keys: readonly string[]): string[] {
  return [...keys].sort((a, b) => {
    const ai = FIELD_PRIORITY_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER;
    const bi = FIELD_PRIORITY_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });
}

// ---- internal read-procedure input schemas ----

export const applicationStatusEnum = z.enum([
  "DRAFT",
  "RECEIVED",
  "IN_REVIEW",
  "PENDING_DECISION",
  "APPROVED",
  "CONVERTED",
  "REJECTED",
  "ABANDONED"
]);

/**
 * Statuses worth finding by search. DRAFT (never submitted) and ABANDONED (given
 * up) have no value to someone looking up a past request, so they are left out.
 */
export const SEARCHABLE_APPLICATION_STATUSES = [
  "RECEIVED",
  "IN_REVIEW",
  "PENDING_DECISION",
  "APPROVED",
  "CONVERTED",
  "REJECTED"
] as const satisfies readonly z.infer<typeof applicationStatusEnum>[];

/** A customer's past applications (profile panel): by link or by shared cédula. */
export const listApplicationsByCustomerSchema = z.object({
  customerId: z.uuid({ error: "Invalid customer ID" })
});
export type ListApplicationsByCustomerInput = z.infer<typeof listApplicationsByCustomerSchema>;

export function isSearchableApplicationStatus(status: string): boolean {
  return (SEARCHABLE_APPLICATION_STATUSES as readonly string[]).includes(status);
}

/** Spanish label per status — the one list the Ops app and the solicitud PDF share. */
export const APPLICATION_STATUS_LABELS: Record<z.infer<typeof applicationStatusEnum>, string> = {
  DRAFT: "Borrador",
  RECEIVED: "Recibida",
  IN_REVIEW: "En evaluación",
  PENDING_DECISION: "Esperando decisión",
  APPROVED: "Aprobada",
  CONVERTED: "Convertida",
  REJECTED: "Rechazada",
  ABANDONED: "Desistida"
};

/** CLI (English) label per status; Ops and the PDF use APPLICATION_STATUS_LABELS. */
export const APPLICATION_STATUS_LABELS_EN: Record<z.infer<typeof applicationStatusEnum>, string> = {
  DRAFT: "Draft",
  RECEIVED: "Received",
  IN_REVIEW: "In review",
  PENDING_DECISION: "Pending decision",
  APPROVED: "Approved",
  CONVERTED: "Converted",
  REJECTED: "Rejected",
  ABANDONED: "Abandoned"
};

/**
 * When the site started forwarding Meta ad ids with the form (ad attribution
 * went live). A form application without an adId from before this can't be
 * told apart from an ad click, so its origin is "unknown", not "organic".
 */
export const AD_ATTRIBUTION_START = new Date("2026-09-18T02:52:00.000Z");

/** Where an application came from: the channel, and ad vs organic for the web form. */
export const applicationOriginEnum = z.enum(["ad", "organic", "unknown", "whatsapp", "manual"]);
export type ApplicationOrigin = z.infer<typeof applicationOriginEnum>;

/** Derives an application's origin from its source, adId and createdAt. */
export function applicationOrigin(app: {
  source: string;
  adId?: string | null;
  createdAt: Date | string;
}): ApplicationOrigin {
  if (app.source === "WHATSAPP") return "whatsapp";
  if (app.source === "MANUAL") return "manual";
  if (app.adId) return "ad";
  return new Date(app.createdAt) < AD_ATTRIBUTION_START ? "unknown" : "organic";
}

/** CLI label per origin. */
export const APPLICATION_ORIGIN_LABELS: Record<ApplicationOrigin, string> = {
  ad: "Form (ad)",
  organic: "Form (organic)",
  unknown: "Form (unknown)",
  whatsapp: "WhatsApp",
  manual: "Manual"
};

/** Ops (Spanish) label per origin. */
export const APPLICATION_ORIGIN_LABELS_ES: Record<ApplicationOrigin, string> = {
  ad: "Formulario (anuncio)",
  organic: "Formulario (orgánico)",
  unknown: "Formulario (desconocido)",
  whatsapp: "WhatsApp",
  manual: "Manual"
};

export const listApplicationsSchema = z.object({
  status: applicationStatusEnum.optional(),
  origin: applicationOriginEnum.optional(),
  limit: z.number().int().positive().max(100).optional(),
  offset: z.number().int().nonnegative().optional()
});

export const getApplicationSchema = z
  .object({
    id: z.string().optional(),
    sessionId: z.string().optional()
  })
  .refine((v) => Boolean(v.id || v.sessionId), {
    message: "Provide either id or sessionId"
  });

export type ListApplicationsInput = z.infer<typeof listApplicationsSchema>;
export type GetApplicationInput = z.infer<typeof getApplicationSchema>;

// ---- review (human decision) mutation input schemas ----

// Identifies an application by id or sessionId (at least one required).
const applicationRef = {
  id: z.string().optional(),
  sessionId: z.string().optional()
};
const requireRef = (v: { id?: string; sessionId?: string }) => Boolean(v.id || v.sessionId);
/** Where a review action came from; "extension" = the Mikro Decisión panel. */
const via = { via: z.literal("extension").optional() };
const refMessage = { message: "Provide either id or sessionId" };

/**
 * Assign an application to a reviewer. Without `assigneeId` the caller takes it
 * from the queue; an admin may pass another reviewer's id, or reassign an
 * application that is already in review. See `evaluateTransition` ("assign").
 */
export const assignApplicationSchema = z
  .object({ ...applicationRef, ...via, assigneeId: z.uuid().optional() })
  .refine(requireRef, refMessage);

/** The assigned reviewer's recommendation to the admin (editable while IN_REVIEW). */
export const setRecommendationSchema = z
  .object({ ...applicationRef, ...via, reviewerRecommendation: z.string().trim().max(2000) })
  .refine(requireRef, refMessage);

/** Assigned reviewer hands a complete application to the admin. */
export const sendToDecisionSchema = z
  .object({ ...applicationRef, ...via })
  .refine(requireRef, refMessage);

/** Admin sends a pending application back to its reviewer; the note says why. */
export const returnToReviewerSchema = z
  .object({
    ...applicationRef,
    note: z.string().trim().min(1, "A note is required").max(2000)
  })
  .refine(requireRef, refMessage);

/** Admin approves a pending application with the terms that will be lent. */
export const approveApplicationSchema = z
  .object({
    ...applicationRef,
    approvedAmount: z.number().positive("Approved amount must be positive"),
    approvedTermWeeks: z.number().int().positive("Approved term must be a positive integer"),
    note: z.string().trim().max(2000).optional(),
    /** Why the admin approves against a credit policy hard NO; only valid on one. */
    policyExceptionReason: z
      .string()
      .trim()
      .min(1, "A policy exception needs a reason")
      .max(2000)
      .optional()
  })
  .refine(requireRef, refMessage);

/** Reject with a reason from the fixed list; `note` is required for OTHER. */
export const rejectApplicationSchema = z
  .object({
    ...applicationRef,
    ...via,
    reason: rejectionReasonEnum,
    note: z.string().trim().max(2000).optional()
  })
  .refine(requireRef, refMessage)
  .refine((v) => v.reason !== "OTHER" || Boolean(v.note && v.note.length > 0), {
    message: "A note is required when the reason is OTHER",
    path: ["note"]
  });

/** The customer backed out after approval. */
export const withdrawApplicationSchema = z.object(applicationRef).refine(requireRef, refMessage);

/**
 * Promote a reviewer-completed DRAFT into the active queue (-> RECEIVED). Used
 * when an applicant's partial submission is finished by phone with the reviewer.
 */
export const promoteApplicationSchema = z.object(applicationRef).refine(requireRef, refMessage);

/**
 * Generate the loan contract PDF for an application. The applicant identity
 * comes from the application; the negotiated terms (principal from the request,
 * plus installments/amount/frequency/start) are supplied by the reviewer at the
 * post-approval "Generar contrato" step. The contract text is gender-neutral,
 * so no gender field is collected.
 */
export const generateApplicationContractSchema = z
  .object({
    ...applicationRef,
    installments: z.number().int().positive(),
    installmentAmount: z.number().positive(),
    frequency: z.enum(["DAILY", "WEEKLY", "BIWEEKLY", "MONTHLY"]),
    startDate: z.string().min(1),
    /** Optional overrides if the application data is incomplete. */
    maritalStatus: z.string().trim().max(40).optional(),
    occupation: z.string().trim().max(80).optional()
  })
  .refine(requireRef, refMessage);

export type AssignApplicationInput = z.infer<typeof assignApplicationSchema>;
export type SetRecommendationInput = z.infer<typeof setRecommendationSchema>;
export type SendToDecisionInput = z.infer<typeof sendToDecisionSchema>;
export type ReturnToReviewerInput = z.infer<typeof returnToReviewerSchema>;
export type ApproveApplicationInput = z.infer<typeof approveApplicationSchema>;
export type RejectApplicationInput = z.infer<typeof rejectApplicationSchema>;
export type WithdrawApplicationInput = z.infer<typeof withdrawApplicationSchema>;
export type PromoteApplicationInput = z.infer<typeof promoteApplicationSchema>;
export type GenerateApplicationContractInput = z.infer<typeof generateApplicationContractSchema>;

// ---- signing + conversion (Phase 3) ----

export const getApplicationContractSchema = z.object(applicationRef).refine(requireRef, refMessage);

export const uploadSignedContractSchema = z
  .object({
    ...applicationRef,
    originalName: z.string().min(1).max(255),
    mimeType: z.literal("application/pdf", { error: "Contract must be a PDF" }),
    /** Base64-encoded PDF contents (no data: prefix). */
    dataBase64: z
      .string()
      .min(1, "Contract content is required")
      .refine((b) => Math.ceil((b.length * 3) / 4) <= MAX_ATTACHMENT_SIZE_BYTES, {
        message: "Contract exceeds the maximum allowed size"
      })
  })
  .refine(requireRef, refMessage);

export const convertApplicationSchema = z
  .object({
    ...applicationRef,
    principal: z.number().positive("Principal must be positive"),
    termLength: z.number().int().positive("Term length must be a positive integer"),
    paymentAmount: z.number().positive("Payment amount must be positive"),
    paymentFrequency: paymentFrequencyEnum,
    startingDate: safeOptionalDate,
    moraRate: z.number().min(0).max(1, "moraRate must be between 0 and 1").optional(),
    assignedCollectorId: z.uuid({ error: "Invalid collector ID" }),
    /** Ledger account the principal is disbursed from; defaults to accounting.disbursementAccountId. */
    accountId: z.uuid({ error: "Invalid account ID" }).optional()
  })
  .refine(requireRef, refMessage);

export type GetApplicationContractInput = z.infer<typeof getApplicationContractSchema>;
export type UploadSignedContractInput = z.infer<typeof uploadSignedContractSchema>;
export type ConvertApplicationInput = z.infer<typeof convertApplicationSchema>;

// ---- edit (reviewer correction) ----

// A patch of editable content fields (English keys → display-string values),
// merged over the application's rawData and re-normalized + re-scored.
export const updateApplicationSchema = z
  .object({
    ...applicationRef,
    patch: z.record(z.string(), z.string()).default({})
  })
  .refine(requireRef, refMessage);

export type UpdateApplicationInput = z.infer<typeof updateApplicationSchema>;

// Dashboard-initiated creation: a reviewer manually enters a new application.
// No sessionId required — the server generates one. Patch keys match the public
// form's English content keys (same as updateApplication).
export const createApplicationSchema = z.object({
  patch: z.record(z.string(), z.string()).default({}),
  // When true and the created application has a phone, also send the approved
  // promo template (CTA opens the intake Flow) to that phone after creation.
  sendPromo: z.boolean().default(false)
});

export type CreateApplicationInput = z.infer<typeof createApplicationSchema>;

// ---- identity document images (cédula front/back) ----

/** Which side of the cédula an image represents. */
export const idImageSideEnum = z.enum(["FRONT", "BACK"]);

const idImageMimeType = z.enum(["image/jpeg", "image/png", "image/webp"], {
  error: "ID image must be a JPEG, PNG, or WebP"
});

/**
 * Upload one side of the applicant's cédula. A static image (no OCR/extraction);
 * stored on disk, metadata persisted on the application. Available before the
 * prospect is converted to a customer.
 */
export const uploadIdImageSchema = z
  .object({
    ...applicationRef,
    side: idImageSideEnum,
    originalName: z.string().min(1).max(255),
    mimeType: idImageMimeType,
    /** Base64-encoded image contents (no data: prefix). */
    dataBase64: z
      .string()
      .min(1, "Image content is required")
      .refine((b) => Math.ceil((b.length * 3) / 4) <= MAX_ATTACHMENT_SIZE_BYTES, {
        message: "Image exceeds the maximum allowed size"
      })
  })
  .refine(requireRef, refMessage);

export const getIdImageSchema = z
  .object({ ...applicationRef, side: idImageSideEnum })
  .refine(requireRef, refMessage);

/** Delete one side of the applicant's cédula. */
export const deleteIdImageSchema = z
  .object({ ...applicationRef, side: idImageSideEnum })
  .refine(requireRef, refMessage);

/** Delete the uploaded signed contract from an application. */
export const deleteApplicationContractSchema = z
  .object(applicationRef)
  .refine(requireRef, refMessage);

// ---- evidence documents (business photos, other documents) ----

/** Evidence beyond the two fixed cédula slots. */
export const applicationDocumentKindEnum = z.enum(["BUSINESS_PHOTO", "OTHER"]);

const evidenceMimeType = z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"], {
  error: "File must be a JPEG, PNG, WebP, or PDF"
});

/** Upload one evidence file. Business photos must be images; OTHER may also be a PDF. */
export const uploadApplicationDocumentSchema = z
  .object({
    ...applicationRef,
    kind: applicationDocumentKindEnum,
    label: z.string().trim().max(60).optional(),
    originalName: z.string().min(1).max(255),
    mimeType: evidenceMimeType,
    dataBase64: z
      .string()
      .min(1, "File content is required")
      .refine((b) => Math.ceil((b.length * 3) / 4) <= MAX_ATTACHMENT_SIZE_BYTES, {
        message: "File exceeds the maximum allowed size"
      })
  })
  .refine(requireRef, refMessage)
  .refine((v) => v.kind !== "BUSINESS_PHOTO" || v.mimeType !== "application/pdf", {
    message: "Business photos must be images",
    path: ["mimeType"]
  });

export const deleteApplicationDocumentSchema = z.object({ documentId: z.string().min(1) });
export const getApplicationDocumentSchema = z.object({ documentId: z.string().min(1) });

/** Evidence overview: completeness plus the document list. */
export const getApplicationEvidenceSchema = z.object(applicationRef).refine(requireRef, refMessage);

/** Set (or clear, with null) the business location map link. */
export const setApplicationMapUrlSchema = z
  .object({
    ...applicationRef,
    mapUrl: z
      .string()
      .trim()
      .refine(isMapUrl, { message: "Must be a Google Maps link (https)" })
      .nullable()
  })
  .refine(requireRef, refMessage);

/** The collector's evidence list takes no input. */
export const listEvidenceQueueSchema = z.object({}).optional();

/** One application's evidence task, as a collector sees it. */
export const getEvidenceTaskSchema = z.object(applicationRef).refine(requireRef, refMessage);

export type ApplicationDocumentKind = z.infer<typeof applicationDocumentKindEnum>;
export type SetApplicationMapUrlInput = z.infer<typeof setApplicationMapUrlSchema>;
export type GetEvidenceTaskInput = z.infer<typeof getEvidenceTaskSchema>;
export type UploadApplicationDocumentInput = z.infer<typeof uploadApplicationDocumentSchema>;
export type DeleteApplicationDocumentInput = z.infer<typeof deleteApplicationDocumentSchema>;
export type GetApplicationDocumentInput = z.infer<typeof getApplicationDocumentSchema>;
export type GetApplicationEvidenceInput = z.infer<typeof getApplicationEvidenceSchema>;

export type IdImageSide = z.infer<typeof idImageSideEnum>;
export type UploadIdImageInput = z.infer<typeof uploadIdImageSchema>;
export type GetIdImageInput = z.infer<typeof getIdImageSchema>;
export type DeleteIdImageInput = z.infer<typeof deleteIdImageSchema>;
export type DeleteApplicationContractInput = z.infer<typeof deleteApplicationContractSchema>;

// ---- display label lookup maps (value → human-readable Spanish) ----

export const BUSINESS_TYPE_LABELS: Record<string, string> = {
  COLMADO: "Colmado",
  SUPERMERCADO_PEQUENO: "Supermercado pequeño",
  FARMACIA: "Farmacia",
  FERRETERIA: "Ferretería",
  DISTRIBUIDORA_ALIMENTOS: "Distribuidora de alimentos",
  PANADERIA: "Panadería",
  CLINICA_PEQUENA: "Clínica pequeña",
  LABORATORIO: "Laboratorio",
  AGUA_PURIFICADA: "Agua purificada",
  VETERINARIA: "Veterinaria",
  PAPELERIA: "Papelería",
  VENTA_REPUESTOS: "Venta de repuestos",
  LAVANDERIA: "Lavandería",
  SERVICIOS_FUNERARIOS: "Servicios funerarios",
  SALON_BELLEZA_BARBERIA: "Salón de belleza / barbería",
  CENTRO_UNAS: "Centro de uñas",
  RESTAURANTE: "Restaurante",
  FOOD_TRUCK: "Food truck",
  BOUTIQUE_ROPA: "Boutique / tienda de ropa",
  GIMNASIO: "Gimnasio",
  TALLER_MECANICO: "Taller mecánico",
  DEALER_VEHICULOS: "Dealer de vehículos",
  EBANISTERIA: "Ebanistería",
  IMPRENTA: "Imprenta",
  ESTUDIO_FOTOGRAFICO: "Estudio fotográfico",
  EMPRESA_EVENTOS: "Empresa de eventos",
  HELADERIA: "Heladería",
  TIENDA_MUEBLES: "Tienda de muebles",
  BANCA_APUESTAS: "Banca de apuestas",
  DISCOTECA: "Discoteca",
  BAR_LIQUOR_STORE: "Bar / liquor store",
  VENTA_AMBULANTE: "Venta ambulante",
  NEGOCIO_DIGITAL: "Negocio totalmente digital",
  REVENTA_REDES: "Reventa por redes sociales",
  AGRICULTURA: "Agricultura",
  PESCA_ARTESANAL: "Pesca artesanal",
  CONSTRUCCION_PEQUENA: "Construcción independiente pequeña",
  OTRO: "Otro"
};

export const PROVINCE_LABELS: Record<string, string> = Object.fromEntries(
  PROVINCES.map((p) => [p.value, p.label])
);

// ---- manual purge (hard delete) ----

/**
 * Permanently delete a loan application (manual purge of an abandoned/dead flow).
 * Irreversible: the row is removed and any stored contract file is unlinked.
 * Not allowed for CONVERTED applications (they own a real Customer + Loan).
 */
export const deleteApplicationSchema = z.object(applicationRef).refine(requireRef, refMessage);

export type DeleteApplicationInput = z.infer<typeof deleteApplicationSchema>;

// ---- application summary PDF ----

/** Generate a printable summary PDF of any application. Stateless — no side effects. */
export const generateApplicationSummarySchema = z
  .object(applicationRef)
  .refine(requireRef, refMessage);

export type GenerateApplicationSummaryInput = z.infer<typeof generateApplicationSummarySchema>;

// ---- standalone promo send ----

/** Send the promo template to a phone without creating a loan application. */
export const sendPromoSchema = z.object({ phone: z.string() });

export type SendPromoInput = z.infer<typeof sendPromoSchema>;
