import * as v from "valibot";

export const digitalMethods = ["GCASH", "PAYMAYA", "BANK_TRANSFER"] as const;
export const digitalMethodSchema = v.picklist(digitalMethods);
export type DigitalMethod = v.InferOutput<typeof digitalMethodSchema>;

export function checkoutText(max: number, required = true) {
  return v.pipe(
    v.string(),
    v.trim(),
    v.minLength(required ? 1 : 0, "Fill in this field"),
    v.maxLength(max),
    v.check((text) => !/\p{Cc}/u.test(text), "Remove control characters"),
  );
}
const optionalText = (max: number) => v.optional(checkoutText(max, false), "");
const instructions = (max: number) =>
  v.optional(v.pipe(v.string(), v.trim(), v.maxLength(max)), "");

const receivingAccount = v.object({
  method: digitalMethodSchema,
  enabled: v.boolean(),
  accountName: optionalText(120),
  accountNumber: optionalText(64),
  bankName: optionalText(120),
  branch: optionalText(120),
  instructions: instructions(1000),
});

export const checkoutSettingsInput = v.pipe(
  v.object({
    requirePaymentProof: v.boolean(),
    requireCustomerEmail: v.optional(v.boolean()),
    methods: v.pipe(v.array(receivingAccount), v.maxLength(3)),
    expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  }),
  v.forward(
    v.check(
      ({ methods }) => new Set(methods.map((item) => item.method)).size === methods.length,
      "Configure each payment method once",
    ),
    ["methods"],
  ),
  v.forward(
    v.check(
      ({ methods }) =>
        methods.every(
          (item) =>
            !item.enabled ||
            Boolean(
              item.accountName &&
                item.accountNumber &&
                (item.method !== "BANK_TRANSFER" || item.bankName),
            ),
        ),
      "Enter the receiving account name, number, and bank name where applicable",
    ),
    ["methods"],
  ),
  v.forward(
    v.check(
      ({ methods, requirePaymentProof }) =>
        !requirePaymentProof || methods.some((item) => item.enabled),
      "Enable at least one payment method",
    ),
    ["methods"],
  ),
);
export type CheckoutSettingsInput = v.InferOutput<typeof checkoutSettingsInput>;

export const paymentSubmissionInput = v.object({
  senderName: checkoutText(120),
  reference: checkoutText(120),
  amount: v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d{1,10}(?:\.\d{1,2})?$/, "Enter an amount with up to two decimal places"),
  ),
  paidAt: v.pipe(
    v.string(),
    v.isoTimestamp(),
    v.check((value) => Number.isFinite(Date.parse(value)), "Enter a valid date and time"),
  ),
  timeZone: v.pipe(
    checkoutText(80),
    v.check((zone) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, "Select a valid time zone"),
  ),
  sendingBank: optionalText(120),
  note: instructions(500),
  proofId: v.pipe(v.string(), v.regex(/^[a-f0-9]{24}$/i, "Upload a payment screenshot")),
  capability: checkoutText(2048),
});
