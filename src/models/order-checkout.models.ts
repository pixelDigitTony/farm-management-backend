import { Schema } from "mongoose";
import { createModel, objectId, schemaOptions } from "./helpers.js";

const checkoutSettings = new Schema(
  {
    businessId: { ...objectId("Business", true), unique: true },
    requirePaymentProof: { type: Boolean, required: true },
    requireCustomerEmail: { type: Boolean, default: false },
    revision: { type: Number, required: true },
    methods: {
      type: [
        new Schema(
          {
            method: String,
            enabled: Boolean,
            accountName: String,
            accountNumber: String,
            bankName: String,
            branch: String,
            instructions: String,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    updatedByUserId: objectId("User", true),
  },
  schemaOptions,
);

const proof = new Schema(
  {
    businessId: objectId("Business", true),
    landingPageId: objectId("LandingPage", true),
    idempotencyKey: { type: String, required: true },
    method: { type: String, required: true },
    recipientFingerprint: { type: String, required: true },
    bytes: { type: Buffer, required: true, select: false },
    mime: String,
    width: Number,
    height: Number,
    byteLength: Number,
    sha256: String,
    slot: Number,
    orderId: objectId("CustomerOrder"),
    expireAt: Date,
  },
  schemaOptions,
);
proof.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
proof.index({ businessId: 1, landingPageId: 1, idempotencyKey: 1, slot: 1 }, { unique: true });
proof.index(
  { businessId: 1, orderId: 1 },
  { unique: true, partialFilterExpression: { orderId: { $exists: true } } },
);

export const OrderCheckoutSettings = createModel("OrderCheckoutSettings", checkoutSettings);
export const OrderPaymentProof = createModel("OrderPaymentProof", proof);
