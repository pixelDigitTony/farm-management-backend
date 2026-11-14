import mongoose from "mongoose";
import sharp from "sharp";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import {
  AuthSession,
  Business,
  CatalogProduct,
  CustomerOrder,
  OrderCheckoutSettings,
  OrderPaymentProof,
  User,
} from "../../src/models/index.js";
import { updateOrderStatus } from "../../src/services/commerce.service.js";
import { seedBrowserFixtures, testCredentials } from "../support/seed.js";
import { startTestDatabase } from "./database.js";

let stop: (() => Promise<void>) | undefined;
let fixture: Awaited<ReturnType<typeof seedBrowserFixtures>>;
beforeAll(async () => {
  stop = await startTestDatabase();
  fixture = await seedBrowserFixtures();
});
afterAll(async () => {
  await stop?.();
});
async function login() {
  return request(app)
    .post("/api/auth/login")
    .send({ method: "EMAIL_PASSWORD", ...testCredentials })
    .expect(200);
}
function orderInput(key: string, expectedTotal = 100) {
  return {
    idempotencyKey: key,
    customer: { firstName: "Test", lastName: "Customer", phone: "+639171234568", email: "" },
    fulfillmentMethod: "PICKUP",
    paymentMethod: "PAY_ON_PICKUP",
    items: [
      {
        sourceType: "PRODUCT",
        sourceId: fixture.products[0]?.id,
        quantity: 1,
        expectedUnitPrice: 100,
      },
    ],
    expectedTotal,
  };
}

describe("real authentication and public checkout", () => {
  it("rejects absent or malformed credentials on private endpoints", async () => {
    await request(app).get("/api/resources/inventory-items").expect(401);
    await request(app)
      .get("/api/resources/inventory-items")
      .set("Authorization", "Bearer invalid")
      .expect(401);
  });
  it("issues an HttpOnly refresh cookie and refuses revoked sessions", async () => {
    const result = await login();
    const cookies = result.get("Set-Cookie");
    expect(cookies?.join(";")).toContain("HttpOnly");
    await request(app).get("/api/auth/me").auth(result.body.token, { type: "bearer" }).expect(200);
    await AuthSession.updateMany(
      { userId: fixture.user.id },
      { $set: { revokedAt: new Date(), revokeReason: "SECURITY" } },
    );
    await request(app).get("/api/auth/me").auth(result.body.token, { type: "bearer" }).expect(401);
  });
  it("enforces the existing highest-role boundary using current database state", async () => {
    const result = await login();
    await User.updateOne({ _id: fixture.user.id }, { $set: { role: 1 } });
    try {
      await request(app)
        .get("/api/catalog/products")
        .auth(result.body.token, { type: "bearer" })
        .expect(403);
    } finally {
      await User.updateOne({ _id: fixture.user.id }, { $set: { role: 0 } });
    }
  });
  it("returns the existing order on a concurrent checkout retry", async () => {
    const body = orderInput("idempotent_checkout_request");
    const responses = await Promise.all([
      request(app).post("/api/public/landing-pages/test-farm/orders").send(body),
      request(app).post("/api/public/landing-pages/test-farm/orders").send(body),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(responses[0]?.body.orderNumber).toBe(responses[1]?.body.orderNumber);
    expect(await CustomerOrder.countDocuments({ idempotencyKey: body.idempotencyKey })).toBe(1);
  });
  it("rejects stale prices with the existing price-review response contract", async () => {
    const result = await request(app)
      .post("/api/public/landing-pages/test-farm/orders")
      .send(orderInput("stale_price_checkout_request", 1))
      .expect(409);
    expect(result.body.code).toBe("PRICES_CHANGED");
    expect(result.body.details).toHaveProperty("total");
    expect(
      await CustomerOrder.countDocuments({ idempotencyKey: "stale_price_checkout_request" }),
    ).toBe(0);
  });
  it("rejects products belonging to another business", async () => {
    const foreign = await CatalogProduct.create({
      businessId: new mongoose.Types.ObjectId(),
      productCode: "FOREIGN",
      name: "Foreign",
      basePrice: 100,
    });
    const body = orderInput("foreign_product_checkout_request");
    const item = body.items[0];
    if (!item) throw new Error("Missing fixture order item");
    body.items[0] = { ...item, sourceId: foreign.id };
    await request(app).post("/api/public/landing-pages/test-farm/orders").send(body).expect(422);
  });
  it("reserves and restores stock exactly once through concurrent status transitions", async () => {
    const result = await request(app)
      .post("/api/public/landing-pages/test-farm/orders")
      .send(orderInput("transition_checkout_request"))
      .expect(201);
    const order = await CustomerOrder.findOne({ orderNumber: result.body.orderNumber });
    if (!order) throw new Error("Missing test order");
    const outcomes = await Promise.allSettled([
      updateOrderStatus(fixture.business._id, fixture.user._id, order.id, { status: "CONFIRMED" }),
      updateOrderStatus(fixture.business._id, fixture.user._id, order.id, { status: "CONFIRMED" }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect((await CatalogProduct.findById(fixture.products[0]?.id))?.availableQuantity).toBe(999);
    await updateOrderStatus(fixture.business._id, fixture.user._id, order.id, {
      status: "CANCELLED",
      cancellationReason: "Test cancellation",
    });
    expect((await CatalogProduct.findById(fixture.products[0]?.id))?.availableQuantity).toBe(1000);
    expect(
      (await CustomerOrder.findById(order.id).select("+transitionLock"))?.transitionLock,
    ).toBeNull();
  });
  it("hides published pages for archived businesses", async () => {
    await Business.updateOne({ _id: fixture.business.id }, { $set: { isArchived: true } });
    try {
      await request(app).get("/api/public/landing-pages/test-farm").expect(404);
    } finally {
      await Business.updateOne({ _id: fixture.business.id }, { $set: { isArchived: false } });
    }
  });
  it("allows only one order to reserve the last unit, with no stuck lock on the loser", async () => {
    const productId = fixture.products[0]?.id;
    await CatalogProduct.updateOne({ _id: productId }, { $set: { availableQuantity: 1 } });
    const orderIds: string[] = [];
    for (const key of ["last_unit_first_request", "last_unit_second_request"]) {
      const result = await request(app)
        .post("/api/public/landing-pages/test-farm/orders")
        .send(orderInput(key))
        .expect(201);
      const order = await CustomerOrder.findOne({ orderNumber: result.body.orderNumber });
      if (!order) throw new Error("Missing checkout order");
      orderIds.push(order.id);
    }
    const outcomes = await Promise.allSettled(
      orderIds.map((id) =>
        updateOrderStatus(fixture.business._id, fixture.user._id, id, { status: "CONFIRMED" }),
      ),
    );
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await CatalogProduct.findById(productId))?.availableQuantity).toBe(0);
    const orders = await CustomerOrder.find({ _id: { $in: orderIds } }).select("+transitionLock");
    expect(orders.filter((order) => order.stockReserved)).toHaveLength(1);
    expect(orders.every((order) => order.transitionLock === null)).toBe(true);
    const winner = orders.find((order) => order.stockReserved);
    if (!winner) throw new Error("No order reserved the last unit");
    await updateOrderStatus(fixture.business._id, fixture.user._id, winner.id, {
      status: "CANCELLED",
      cancellationReason: "Restore test stock",
    });
    expect((await CatalogProduct.findById(productId))?.availableQuantity).toBe(1);
  });

  it("enforces the store email setting independently of payment proof", async () => {
    const token = (await login()).body.token;
    const merchant = "/api/orders/checkout-settings";
    const storefront = "/api/public/landing-pages/test-farm";
    const settings = { requirePaymentProof: false, methods: [] };
    const current = await request(app).get(merchant).auth(token, { type: "bearer" }).expect(200);
    expect(current.body.requireCustomerEmail).toBe(false);
    const enabled = await request(app)
      .patch(merchant)
      .auth(token, { type: "bearer" })
      .send({ ...settings, requireCustomerEmail: true, expectedRevision: current.body.revision })
      .expect(200);
    try {
      const page = await request(app).get(storefront).expect(200);
      expect(page.body.checkoutPolicy).toMatchObject({
        requireCustomerEmail: true,
        requirePaymentProof: false,
      });
      const body = {
        ...orderInput("required_email_checkout_req"),
        expectedPolicyRevision: enabled.body.revision,
      };
      const missing = await request(app)
        .post(`${storefront}/orders`)
        .send({ ...body, customer: { ...body.customer, email: "  " } })
        .expect(422);
      expect(missing.body.code).toBe("CUSTOMER_EMAIL_REQUIRED");
      await request(app)
        .post(`${storefront}/orders`)
        .send({ ...body, customer: { ...body.customer, email: "not-an-email" } })
        .expect(422);
      expect(await CustomerOrder.exists({ idempotencyKey: body.idempotencyKey })).toBeNull();
      await request(app)
        .post(`${storefront}/orders`)
        .send({ ...body, customer: { ...body.customer, email: "buyer@example.test" } })
        .expect(201);
      expect(
        (await CustomerOrder.findOne({ idempotencyKey: body.idempotencyKey }))?.customer.email,
      ).toBe("buyer@example.test");
      const disabled = await request(app)
        .patch(merchant)
        .auth(token, { type: "bearer" })
        .send({ ...settings, requireCustomerEmail: false, expectedRevision: enabled.body.revision })
        .expect(200);
      await request(app)
        .post(`${storefront}/orders`)
        .send({
          ...orderInput("optional_email_checkout_req"),
          expectedPolicyRevision: disabled.body.revision,
        })
        .expect(201);
    } finally {
      await OrderCheckoutSettings.deleteOne({ businessId: fixture.business._id });
    }
  });

  it("requires scoped evidence, commits it once, and serves the screenshot only to authorized staff", async () => {
    const token = (await login()).body.token;
    const merchant = "/api/orders/checkout-settings";
    const storefront = "/api/public/landing-pages/test-farm";
    const methods = [
      { method: "GCASH", enabled: true, accountName: "Fixture Store", accountNumber: "000123" },
      { method: "PAYMAYA", enabled: true, accountName: "Fixture Store", accountNumber: "000124" },
      {
        method: "BANK_TRANSFER",
        enabled: true,
        accountName: "Fixture Store",
        accountNumber: "000125",
        bankName: "Fixture Bank",
      },
    ];
    const current = await request(app).get(merchant).auth(token, { type: "bearer" }).expect(200);
    expect(current.body.requirePaymentProof).toBe(false);
    await request(app)
      .patch(merchant)
      .auth(token, { type: "bearer" })
      .send({ expectedRevision: 0, requirePaymentProof: true, methods: [] })
      .expect(422);
    const saved = await request(app)
      .patch(merchant)
      .auth(token, { type: "bearer" })
      .send({ expectedRevision: 0, requirePaymentProof: true, methods })
      .expect(200);
    try {
      await request(app)
        .patch(merchant)
        .auth(token, { type: "bearer" })
        .send({ expectedRevision: 0, requirePaymentProof: false, methods })
        .expect(409);
      const page = await request(app).get(storefront).expect(200);
      expect(page.body.checkoutPolicy).toMatchObject({
        requirePaymentProof: true,
        revision: saved.body.revision,
        methods: expect.arrayContaining([
          expect.objectContaining({ method: "GCASH", accountNumber: "000123" }),
        ]),
      });
      expect(page.body.checkoutPolicy.updatedByUserId).toBeUndefined();
      const cart = {
        ...orderInput("proof_checkout_request_key"),
        expectedPolicyRevision: saved.body.revision,
      };
      const cash = await request(app).post(`${storefront}/orders`).send(cart).expect(422);
      expect(cash.body.code).toBe("PAYMENT_PROOF_REQUIRED");
      const prepared = await request(app)
        .post(`${storefront}/checkout/prepare`)
        .send(cart)
        .expect(200);
      const bytes = await sharp({
        create: { width: 32, height: 24, channels: 3, background: "white" },
      })
        .png()
        .toBuffer();
      const upload = (method: string, image: Buffer) =>
        request(app)
          .post(`${storefront}/payment-proofs`)
          .set("Content-Type", "image/png")
          .set("X-Payment-Method", method)
          .set("X-Payment-Capability", prepared.body.capability)
          .send(image);
      await upload("GCASH", Buffer.from("not a screenshot")).expect(422);
      const proof = await upload("GCASH", bytes).expect(201);
      const paymentSubmission = {
        senderName: "Ada Reyes",
        reference: "001847",
        amount: "100.00",
        paidAt: new Date().toISOString(),
        timeZone: "Asia/Manila",
        proofId: proof.body.proofId,
        capability: prepared.body.capability,
      };
      const body = { ...cart, paymentMethod: "GCASH", paymentSubmission };
      await request(app)
        .post(`${storefront}/orders`)
        .send({ ...body, idempotencyKey: "another_proof_checkout_key" })
        .expect(422);
      await request(app)
        .post(`${storefront}/orders`)
        .send({ ...body, paymentMethod: "PAYMAYA" })
        .expect(422);
      const results = await Promise.all([
        request(app).post(`${storefront}/orders`).send(body),
        request(app).post(`${storefront}/orders`).send(body),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([200, 201]);
      expect(results[0]?.body).toMatchObject({ status: "PENDING", proofSubmitted: true });
      expect(results[0]?.body.paymentSubmission).toBeUndefined();
      const order = await CustomerOrder.findOne({ idempotencyKey: cart.idempotencyKey });
      expect(order?.customer.name).toBe("Test Customer");
      expect(order?.paymentSubmission.reference).toBe("001847");
      const screenshot = await OrderPaymentProof.findById(proof.body.proofId);
      expect(String(screenshot?.orderId)).toBe(order?.id);
      expect(screenshot?.expireAt).toBeUndefined();
      const proofPath = `/api/orders/${order?.id}/payment-proof`;
      await request(app).get(proofPath).expect(401);
      const read = await request(app).get(proofPath).auth(token, { type: "bearer" }).expect(200);
      expect(read.headers["content-type"]).toBe("image/webp");
      expect(read.headers["cache-control"]).toContain("no-store");
      await request(app).get(`/api/public/images/${proof.body.proofId}`).expect(404);
      const otherBusiness = await Business.create({
        businessName: "Proof Access Fixture",
        businessNameNormalized: "proof access fixture",
      });
      const foreignEmail = "proof-owner@example.test";
      await User.create({
        businessId: otherBusiness._id,
        name: "Proof Access Owner",
        email: foreignEmail,
        emailNormalized: foreignEmail,
        phone: "+639171234580",
        phoneNormalized: "+639171234580",
        passwordHash: fixture.user.passwordHash,
        mpinHash: fixture.user.mpinHash,
        emailVerifiedAt: new Date(),
        isApproved: true,
        status: "ACTIVE",
        role: 0,
      });
      const foreignLogin = await request(app)
        .post("/api/auth/login")
        .send({ method: "EMAIL_PASSWORD", email: foreignEmail, password: testCredentials.password })
        .expect(200);
      await request(app)
        .get(proofPath)
        .auth(foreignLogin.body.token, { type: "bearer" })
        .expect(404);
      const foreignSettings = await request(app)
        .get(merchant)
        .auth(foreignLogin.body.token, { type: "bearer" })
        .expect(200);
      expect(foreignSettings.body).toMatchObject({
        requirePaymentProof: false,
        revision: 0,
        methods: [],
      });

      await request(app)
        .patch(merchant)
        .auth(token, { type: "bearer" })
        .send({ expectedRevision: saved.body.revision, requirePaymentProof: false, methods })
        .expect(200);
      await request(app).post(`${storefront}/orders`).send(body).expect(200);
      await request(app)
        .post(`${storefront}/orders`)
        .send({
          ...body,
          paymentSubmission: { ...paymentSubmission, amount: "99.00" },
        })
        .expect(409);
    } finally {
      await OrderCheckoutSettings.deleteOne({ businessId: fixture.business._id });
    }
  });
});
