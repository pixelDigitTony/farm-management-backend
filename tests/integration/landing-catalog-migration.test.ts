import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { Business, CatalogCategory, CatalogProduct, LandingPage } from "../../src/models/index.js";
import { migrateLandingCatalog } from "../../src/services/landing-catalog-migration.js";
import { seedBrowserFixtures, testCredentials } from "../support/seed.js";
import { startTestDatabase } from "./database.js";

let stop: (() => Promise<void>) | undefined;
let fixture: Awaited<ReturnType<typeof seedBrowserFixtures>>;
beforeAll(async () => {
  stop = await startTestDatabase();
  fixture = await seedBrowserFixtures();
  await LandingPage.collection.createIndex({ businessId: 1 }, { unique: true });
  await LandingPage.collection.createIndex(
    { businessId: 1 },
    {
      name: "unique_legacy_default",
      unique: true,
      partialFilterExpression: { isLegacyDefault: true },
    },
  );
  await CatalogProduct.updateOne(
    { _id: fixture.products[0]?._id },
    { $set: { isActive: false, isOrderable: false } },
  );
  await CatalogProduct.updateOne(
    { _id: fixture.products[1]?._id },
    {
      $set: {
        availabilitySchedule: {
          mode: "CUSTOM_DATES",
          timezone: "Asia/Manila",
          dates: ["2040-01-01"],
        },
      },
    },
  );
});
afterAll(async () => {
  await stop?.();
});
describe("landing catalog migration rehearsal", () => {
  it("keeps dry runs read-only, safely replaces the old index, and is repeatable", async () => {
    const pageBefore = await LandingPage.findOne().lean();
    const before = await CatalogProduct.countDocuments({
      availabilitySchedule: { $exists: false },
    });
    const dry = await migrateLandingCatalog();
    expect(dry.conflicts).toEqual([]);
    expect(dry.productsWithoutSchedule).toBe(before);
    expect(await CatalogCategory.countDocuments()).toBe(0);
    const login = await request(app)
      .post("/api/auth/login")
      .send({ method: "EMAIL_PASSWORD", ...testCredentials })
      .expect(200);
    const authorization = { Authorization: `Bearer ${login.body.token}` };
    const input = {
      name: "Second",
      slug: "second-after-migration",
      templateId: "everyday-boutique",
    };
    const operationKey = randomUUID();
    const create = (slug = input.slug, idempotencyKey = operationKey) =>
      request(app)
        .post("/api/landing-page/pages")
        .set(authorization)
        .set("Idempotency-Key", idempotencyKey)
        .send({ ...input, slug });
    await request(app)
      .get("/api/landing-page/subdomains/availability")
      .query({ slug: input.slug })
      .set(authorization)
      .expect(200, { slug: input.slug, status: "AVAILABLE" });
    const blocked = await create().expect(503);
    expect(blocked.body.code).toBe("LANDING_PAGE_DATABASE_UPGRADE_REQUIRED");
    expect(await LandingPage.countDocuments({ businessId: fixture.business._id })).toBe(1);

    await migrateLandingCatalog(true);
    const categories = await CatalogCategory.countDocuments();
    await migrateLandingCatalog(true);
    expect(await CatalogCategory.countDocuments()).toBe(categories);
    expect(await CatalogProduct.countDocuments({ availabilitySchedule: { $exists: false } })).toBe(
      0,
    );
    const inactive = await CatalogProduct.findById(fixture.products[0]?._id).lean();
    expect(inactive?.isActive).toBe(false);
    expect(inactive?.isOrderable).toBe(false);
    expect(
      (await CatalogProduct.findById(fixture.products[1]?._id).lean())?.availabilitySchedule.mode,
    ).toBe("CUSTOM_DATES");
    const pageAfter = await LandingPage.findById(pageBefore?._id).lean();
    expect(pageAfter?.slug).toBe(pageBefore?.slug);
    expect(pageAfter?.publishedSnapshot).toEqual(pageBefore?.publishedSnapshot);
    expect(pageAfter?.isLegacyDefault).toBe(true);
    expect(
      (await Business.findById(fixture.business._id).lean())?.landingCatalogMigrationVersion,
    ).toBe(1);
    const indexes = await LandingPage.collection.indexes();
    expect(indexes.map(({ name }) => name)).not.toContain("businessId_1");
    expect(indexes.map(({ name }) => name)).toContain("unique_legacy_default");
    const created = await create().expect(201);
    expect(created.body.page.slug).toBe(input.slug);
    expect(created.body.variant.landingPageId).toBe(created.body.page._id);
    const replayed = await create().expect(201);
    expect(replayed.body.page._id).toBe(created.body.page._id);
    const collision = await create(input.slug, randomUUID()).expect(409);
    expect(collision.body.code).toBe("SUBDOMAIN_TAKEN");
    expect(await LandingPage.countDocuments({ businessId: fixture.business._id })).toBe(2);
  });
});
