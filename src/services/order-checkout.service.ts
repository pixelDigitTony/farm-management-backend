import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import type { Types } from "mongoose";
import sharp, { type OutputInfo } from "sharp";
import { env } from "../config/env.js";
import { decimal, moneyString } from "../lib/decimal.js";
import { HttpError } from "../lib/http-error.js";
import { OrderCheckoutSettings, OrderPaymentProof } from "../models/order-checkout.models.js";
import type { PublicOrderInput } from "../validation/commerce.js";
import type { CheckoutSettingsInput, DigitalMethod } from "../validation/order-checkout.js";

type ReceivingAccount = CheckoutSettingsInput["methods"][number];
type Scope = { _id: Types.ObjectId; businessId: Types.ObjectId };
type Policy = Awaited<ReturnType<typeof checkoutPolicy>>;
const audience = "landing-payment-proof";
export const proofByteLimit = 10 * 1024 * 1024;
const mimeFormats = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp" } as const;
let activeDecodes = 0;

export function checkoutHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function getCheckoutSettings(businessId: Types.ObjectId) {
  const record = await OrderCheckoutSettings.findOne({ businessId }).lean();
  return {
    requirePaymentProof: (record?.requirePaymentProof ?? false) as boolean,
    requireCustomerEmail: (record?.requireCustomerEmail ?? false) as boolean,
    revision: (record?.revision ?? 0) as number,
    methods: (record?.methods ?? []) as ReceivingAccount[],
  };
}

export async function saveCheckoutSettings(
  businessId: Types.ObjectId,
  userId: Types.ObjectId,
  input: CheckoutSettingsInput,
) {
  const { expectedRevision, ...settings } = input;
  try {
    const saved = await OrderCheckoutSettings.findOneAndUpdate(
      { businessId, revision: expectedRevision },
      { $set: { ...settings, updatedByUserId: userId, revision: expectedRevision + 1 } },
      { returnDocument: "after", runValidators: true, upsert: expectedRevision === 0 },
    );
    if (saved)
      return {
        ...settings,
        requireCustomerEmail: (saved.requireCustomerEmail ?? false) as boolean,
        revision: saved.revision as number,
      };
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  throw new HttpError(
    409,
    "Checkout settings changed. Reload the saved settings before trying again.",
    undefined,
    "CHECKOUT_SETTINGS_CHANGED",
  );
}

export async function checkoutPolicy(businessId: Types.ObjectId, orderingEnabled: boolean) {
  const settings = await getCheckoutSettings(businessId);
  const requirePaymentProof = orderingEnabled && settings.requirePaymentProof;
  return {
    revision: settings.revision,
    requirePaymentProof,
    requireCustomerEmail: orderingEnabled && settings.requireCustomerEmail,
    methods: requirePaymentProof
      ? settings.methods
          .filter((method) => method.enabled)
          .map(({ enabled: _enabled, ...method }) => method)
      : [],
  };
}

function proofScope(page: Scope, idempotencyKey: string) {
  return { businessId: page.businessId, landingPageId: page._id, idempotencyKey };
}

export function issueProofCapability(page: Scope, idempotencyKey: string, revision: number) {
  return jwt.sign(
    { key: idempotencyKey, business: String(page.businessId), page: String(page._id), revision },
    env.JWT_SECRET,
    { algorithm: "HS256", audience, expiresIn: "30m" },
  );
}

export function assertPolicyRevision(expected: number | undefined, policy: Policy) {
  if ((expected !== undefined || policy.requirePaymentProof) && expected !== policy.revision)
    throw new HttpError(
      409,
      "Checkout settings changed. Review your checkout details before continuing.",
      undefined,
      "CHECKOUT_SETTINGS_CHANGED",
    );
}

function verifyCapability(token: string, page: Scope, policy: Policy): string {
  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"], audience });
  } catch {
    throw new HttpError(
      422,
      "Refresh the payment step before continuing.",
      undefined,
      "PAYMENT_PREPARATION_EXPIRED",
    );
  }
  if (
    typeof payload === "string" ||
    payload.business !== String(page.businessId) ||
    payload.page !== String(page._id) ||
    typeof payload.key !== "string"
  )
    throw new HttpError(
      422,
      "This payment upload belongs to another checkout.",
      undefined,
      "PAYMENT_PROOF_INVALID",
    );
  assertPolicyRevision(payload.revision, policy);
  return payload.key;
}

function receivingMethod(policy: Policy, method: string) {
  const recipient = policy.methods.find((entry) => entry.method === method);
  if (!recipient) throw new HttpError(422, "Select an available payment method.");
  return recipient;
}

// Instructions may change without changing where a completed transfer went.
function recipientFingerprint(recipient: Policy["methods"][number]) {
  return checkoutHash([
    recipient.method,
    recipient.bankName,
    recipient.accountName,
    recipient.accountNumber,
    recipient.branch,
  ]);
}

export async function savePaymentProof(
  page: Scope,
  policy: Policy,
  method: DigitalMethod,
  token: string,
  body: Buffer,
  contentType: string,
) {
  const key = verifyCapability(token, page, policy);
  const recipient = receivingMethod(policy, method);
  const expectedFormat = mimeFormats[contentType as keyof typeof mimeFormats];
  if (!expectedFormat) throw new HttpError(415, "Choose a JPEG, PNG, or WebP screenshot.");
  if (!Buffer.isBuffer(body) || body.length === 0)
    throw new HttpError(422, "Choose a payment screenshot.");
  if (body.length > proofByteLimit)
    throw new HttpError(413, "Choose a screenshot of 10 MiB or less.");
  const scope = proofScope(page, key);
  const fingerprint = recipientFingerprint(recipient);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const previous = await OrderPaymentProof.find({ ...scope, expireAt: { $gt: new Date() } })
    .select("slot method sha256 recipientFingerprint")
    .lean();
  const matching = previous.find(
    (proof) =>
      proof.method === method &&
      proof.sha256 === sha256 &&
      proof.recipientFingerprint === fingerprint,
  );
  if (matching) return { proofId: String(matching._id) };
  if (previous.length >= 6 || activeDecodes >= 3)
    throw new HttpError(429, "Payment upload limit reached. Wait before trying again.");
  let image: { data: Buffer; info: OutputInfo };
  activeDecodes += 1;
  try {
    const input = sharp(body, { limitInputPixels: 40_000_000, failOn: "warning" });
    const metadata = await input.metadata();
    if (metadata.format !== expectedFormat || (metadata.pages ?? 1) !== 1)
      throw new HttpError(415, "Choose a single image that matches its file type.");
    image = await input
      .autoOrient()
      .resize({
        width: 4096,
        height: 4096,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 94 })
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      422,
      "This screenshot could not be read. Choose another image.",
      undefined,
      "PAYMENT_PROOF_INVALID",
    );
  } finally {
    activeDecodes -= 1;
  }
  if (image.data.length > proofByteLimit) throw new HttpError(413, "Choose a smaller screenshot.");
  const occupied = new Set(previous.map((proof) => proof.slot));
  for (let slot = 0; slot < 6; slot += 1) {
    if (occupied.has(slot)) continue;
    try {
      const proof = await OrderPaymentProof.create({
        ...scope,
        method,
        recipientFingerprint: fingerprint,
        slot,
        sha256,
        bytes: image.data,
        mime: "image/webp",
        width: image.info.width,
        height: image.info.height,
        byteLength: image.data.length,
        expireAt: new Date(Date.now() + 86_400_000),
      });
      return { proofId: String(proof._id) };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  throw new HttpError(429, "This checkout has reached its screenshot upload limit.");
}

export async function linkPaymentSubmission(
  page: Scope,
  policy: Policy,
  input: PublicOrderInput,
  total: string,
  orderId: Types.ObjectId,
) {
  const evidence = input.paymentSubmission;
  if (!evidence)
    throw new HttpError(
      422,
      "Enter your payment details and upload a screenshot.",
      undefined,
      "PAYMENT_PROOF_REQUIRED",
    );
  const recipient = receivingMethod(policy, input.paymentMethod);
  if (verifyCapability(evidence.capability, page, policy) !== input.idempotencyKey)
    throw new HttpError(
      422,
      "This screenshot belongs to another checkout.",
      undefined,
      "PAYMENT_PROOF_INVALID",
    );
  if (recipient.method === "BANK_TRANSFER" && !evidence.sendingBank)
    throw new HttpError(422, "Enter the sending bank.", undefined, "PAYMENT_DETAILS_INVALID");
  if (decimal(evidence.amount).isZero() && !decimal(total).isZero())
    throw new HttpError(
      422,
      "Enter an amount greater than zero.",
      undefined,
      "PAYMENT_DETAILS_INVALID",
    );
  if (Date.parse(evidence.paidAt) > Date.now() + 300_000)
    throw new HttpError(
      422,
      "Enter a payment time that has already occurred.",
      undefined,
      "PAYMENT_DETAILS_INVALID",
    );
  const linked = await OrderPaymentProof.updateOne(
    {
      ...proofScope(page, input.idempotencyKey),
      _id: evidence.proofId,
      method: recipient.method,
      recipientFingerprint: recipientFingerprint(recipient),
      orderId: { $exists: false },
      expireAt: { $gt: new Date() },
    },
    { $set: { orderId }, $unset: { expireAt: "", slot: "" } },
  );
  if (!linked.modifiedCount)
    throw new HttpError(
      422,
      "Upload a valid screenshot for this checkout and payment method.",
      undefined,
      "PAYMENT_PROOF_INVALID",
    );
  return {
    state: "SUBMITTED_UNVERIFIED",
    senderName: evidence.senderName,
    reference: evidence.reference,
    amount: moneyString(decimal(evidence.amount)),
    paidAt: evidence.paidAt,
    timeZone: evidence.timeZone,
    sendingBank: recipient.method === "BANK_TRANSFER" ? evidence.sendingBank : "",
    note: evidence.note,
    proofId: evidence.proofId,
    policyRevision: policy.revision,
    recipient,
    submittedAt: new Date(),
  };
}
