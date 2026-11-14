import * as v from "valibot";
import { availabilityScheduleSchema } from "../lib/product-availability.js";
import { checkoutText, digitalMethods, paymentSubmissionInput } from "./order-checkout.js";

const requiredText = (maximum: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(maximum));
const optionalText = (maximum: number) =>
  v.optional(v.pipe(v.string(), v.trim(), v.maxLength(maximum)), "");
const nonNegativeNumber = v.pipe(v.number(), v.finite(), v.minValue(0));
const optionalEmail = v.optional(
  v.pipe(
    v.string(),
    v.trim(),
    v.union([v.literal(""), v.pipe(v.string(), v.email(), v.maxLength(160))]),
  ),
  "",
);
const availableQuantity = v.optional(
  v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  null,
);
const httpsUrl = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(1_000),
  v.regex(/^(?:https:\/\/|\/api\/images\/[a-f0-9]{24}$)/i, "Use an HTTPS link or uploaded image"),
);
const variantId = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(80),
  v.regex(/^[A-Za-z0-9_-]+$/),
);

const productVariantSchema = v.object({
  variantId: v.optional(variantId),
  name: requiredText(120),
  sku: optionalText(80),
  attributes: v.optional(
    v.pipe(v.array(v.object({ name: requiredText(40), value: requiredText(80) })), v.maxLength(5)),
    [],
  ),
  price: nonNegativeNumber,
  availableQuantity,
  isAvailable: v.optional(v.boolean(), true),
});

export const catalogProductSchema = v.pipe(
  v.object({
    name: requiredText(120),
    description: optionalText(2_000),
    category: optionalText(80),
    productType: v.optional(
      v.picklist(["CLOTHING", "FARM_PRODUCT", "MERCHANDISE", "OTHER"]),
      "OTHER",
    ),
    mediaUrls: v.optional(
      v.pipe(
        v.array(httpsUrl),
        v.maxLength(8),
        v.check((items) => new Set(items).size === items.length, "Use each media link once"),
      ),
      [],
    ),
    basePrice: nonNegativeNumber,
    availableQuantity,
    variants: v.optional(v.pipe(v.array(productVariantSchema), v.maxLength(30)), []),
    isFeatured: v.optional(v.boolean(), false),
    isOrderable: v.optional(v.boolean(), true),
    isActive: v.optional(v.boolean(), true),
    availabilitySchedule: v.optional(availabilityScheduleSchema),
  }),
  v.check(
    (product) =>
      product.variants.length === 0 ||
      new Set(product.variants.map((variant) => variant.variantId).filter(Boolean)).size ===
        product.variants.filter((variant) => variant.variantId).length,
    "Use a unique id for every product variant",
  ),
);

const orderLineSchema = v.object({
  sourceType: v.picklist(["MENU_ITEM", "PRODUCT"]),
  sourceId: requiredText(80),
  variantId: v.optional(v.nullable(variantId), null),
  quantity: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(99)),
  expectedUnitPrice: v.optional(nonNegativeNumber),
});

const checkoutFields = {
  idempotencyKey: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(16),
    v.maxLength(100),
    v.regex(/^[A-Za-z0-9_-]+$/),
  ),
  fulfillmentMethod: v.picklist(["PICKUP", "DELIVERY"]),
  deliveryAddress: optionalText(500),
  items: v.pipe(v.array(orderLineSchema), v.minLength(1), v.maxLength(30)),
  expectedTotal: v.optional(nonNegativeNumber),
};
const hasDeliveryAddress = (order: { fulfillmentMethod: string; deliveryAddress: string }) =>
  order.fulfillmentMethod !== "DELIVERY" || order.deliveryAddress.length >= 5;

export const checkoutPrepareSchema = v.pipe(
  v.object(checkoutFields),
  v.forward(
    v.check((order) => hasDeliveryAddress(order), "Enter the delivery address"),
    ["deliveryAddress"],
  ),
);

export const publicOrderSchema = v.pipe(
  v.object({
    ...checkoutFields,
    customer: v.object({
      firstName: checkoutText(100),
      lastName: checkoutText(100),
      middleName: v.optional(checkoutText(100, false)),
      suffix: v.optional(checkoutText(30, false)),
      phone: requiredText(40),
      email: optionalEmail,
    }),
    paymentMethod: v.picklist(["PAY_ON_PICKUP", "CASH_ON_DELIVERY", ...digitalMethods]),
    expectedPolicyRevision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
    paymentSubmission: v.optional(paymentSubmissionInput),
    customerNotes: optionalText(1_000),
    analyticsSessionId: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{16,100}$/))),
  }),
  v.forward(
    v.check((order) => hasDeliveryAddress(order), "Enter the delivery address"),
    ["deliveryAddress"],
  ),
  v.check(
    (order) => order.paymentMethod !== "CASH_ON_DELIVERY" || order.fulfillmentMethod === "DELIVERY",
    "Pickup orders must be paid on pickup",
  ),
  v.check(
    (order) => order.paymentMethod !== "PAY_ON_PICKUP" || order.fulfillmentMethod === "PICKUP",
    "Delivery orders must use cash on delivery",
  ),
);

export const orderStatusSchema = v.object({
  status: v.picklist(["CONFIRMED", "PROCESSING", "READY", "COMPLETED", "CANCELLED"]),
  note: optionalText(500),
  cancellationReason: optionalText(500),
});

export type CatalogProductInput = v.InferOutput<typeof catalogProductSchema>;
export type PublicOrderInput = v.InferOutput<typeof publicOrderSchema>;
export type CheckoutPrepareInput = v.InferOutput<typeof checkoutPrepareSchema>;
