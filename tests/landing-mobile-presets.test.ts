import { describe, expect, it } from "vitest";
import { defaultLandingSections } from "../src/services/landing-page-template.js";
import { createLandingPreset, landingTemplates } from "../src/services/landing-presets.js";

const catalog = [
  {
    sourceType: "PRODUCT" as const,
    sourceId: "507f1f77bcf86cd799439011",
    name: "First product",
    isAvailable: true,
    isFeatured: true,
    mediaUrls: ["https://example.test/first.webp"],
  },
  {
    sourceType: "PRODUCT" as const,
    sourceId: "507f1f77bcf86cd799439012",
    name: "Second product",
    isAvailable: true,
    isFeatured: false,
    mediaUrls: [],
  },
];

describe("mobile refinement preset defaults", () => {
  it("enables entrances on mobile in new revisions and preserves historical overrides", () => {
    for (const template of landingTemplates) {
      const heroMotion = (revision: number) =>
        createLandingPreset(template.id, revision, undefined, null, catalog)
          .sections.flatMap((section) => section.components)
          .find((block) => block.type === "HERO")?.motion;
      const genericRevision =
        template.id === "everyday-boutique"
          ? 4
          : template.id === "farm-and-market"
            ? 3
            : template.revision;
      expect(heroMotion(genericRevision)).toMatchObject({ durationMs: 1800, mobile: "SUBTLE" });
      expect(heroMotion(genericRevision - 1)).toMatchObject({
        durationMs: 500,
        mobile: "STATIC",
      });
    }
  });

  it("opts Boutique revision 5 into lookbook motion without changing saved revisions", () => {
    const latest = createLandingPreset("everyday-boutique", 5, "SHOP", null, catalog);
    expect(latest.theme).toMatchObject({
      motionStyle: "BOUTIQUE_LOOKBOOK",
      motionLevel: "EXPRESSIVE",
    });
    expect(
      latest.sections.flatMap((section) => section.components).every((block) => !block.motion),
    ).toBe(true);
    for (const revision of [1, 2, 3, 4])
      expect(
        createLandingPreset("everyday-boutique", revision, "SHOP", null, catalog).theme.motionStyle,
      ).toBeUndefined();
    expect(() => createLandingPreset("farm-and-market", 5, "SHOP", null, catalog)).toThrow(
      "Unsupported template revision",
    );
  });

  it("creates neutral, unlinked story frames across supported templates and revisions", () => {
    for (const template of landingTemplates) {
      for (let revision = 1; revision <= template.revision; revision++) {
        const doc = createLandingPreset(template.id, revision, undefined, null, catalog);
        const blocks = doc.sections.flatMap((section) => section.components);
        for (const block of blocks) {
          if (block.type === "MEDIA_STORY") {
            expect(block.content.body).toBe("Explore the details.");
            expect(block.content.frames.every((frame) => !frame.catalogRef)).toBe(true);
          }
        }
        expect(JSON.stringify(doc)).not.toMatch(/Add your story|Your brand/);
      }
    }
  });

  it("prioritizes contact for inquiry while preserving collection access", () => {
    const doc = createLandingPreset("architectural-escape", undefined, "INQUIRY", null, catalog);
    const hero = doc.sections
      .flatMap((section) => section.components)
      .find((b) => b.type === "HERO");
    if (!hero || hero.type !== "HERO") throw new Error("Missing hero");
    expect([hero.content.primaryLabel, hero.content.primaryUrl]).toEqual([
      "Get in touch",
      "#contact",
    ]);
    expect([hero.content.secondaryLabel, hero.content.secondaryUrl]).toEqual([
      "Explore offerings",
      "#collection",
    ]);
    expect(doc.commerce.orderingEnabled).toBe(false);
  });

  it.each(["SHOP", "CATALOG", "INQUIRY"] as const)(
    "preserves Farm revision 3 %s featured card destinations",
    (goal) => {
      const doc = createLandingPreset("farm-and-market", 3, goal, null, catalog);
      const showcase = doc.sections
        .flatMap((section) => section.components)
        .find((b) => b.type === "SHOWCASE");
      if (!showcase || showcase.type !== "SHOWCASE") throw new Error("Missing showcase");
      expect(showcase.content.heading).toBe("Featured products");
      expect(showcase.content.body).toBe("Explore our collection.");
      expect(showcase.content.items.map((item) => item.title)).toEqual([
        "First product",
        "Second product",
      ]);
      for (const item of showcase.content.items) {
        expect(item.actions[0]).toMatchObject({
          label: goal === "INQUIRY" ? "Contact us" : "Browse collection",
          target: { kind: "SECTION", sectionId: goal === "INQUIRY" ? "contact" : "order" },
        });
      }
      expect(doc.commerce.orderingEnabled).toBe(goal === "SHOP");
    },
  );

  it.each(["SHOP", "CATALOG", "INQUIRY"] as const)(
    "uses one live Farm market for revision 4 %s and keeps its call to action accurate",
    (goal) => {
      const items = Array.from({ length: 201 }, (_, i) => ({
        ...catalog[0]!,
        sourceId: i.toString(16).padStart(24, "0"),
        categoryId: i.toString(16).padStart(24, "0"),
        category: "Department " + i,
      }));
      const doc = createLandingPreset("farm-and-market", undefined, goal, null, items);
      const blocks = doc.sections.flatMap((section) => section.components);
      expect(doc.theme).toMatchObject({ motionStyle: "FARM_MARKET", motionLevel: "EXPRESSIVE" });
      expect(blocks.every((block) => !block.motion)).toBe(true);
      expect(blocks.filter((block) => block.type === "CATALOG")).toHaveLength(1);
      expect(blocks.find((block) => block.type === "HERO")?.content.primaryUrl).toBe(
        goal === "INQUIRY" ? "#contact" : "#order",
      );
      const market = blocks.find((block) => block.type === "CATALOG");
      expect(market?.content).toMatchObject({
        heading: "Featured products",
        categoryBinding: { mode: "ALL_CATEGORIES" },
        catalogItemRefs: [],
      });
      expect(market?.appearance?.farmDepartments).toHaveLength(200);
      expect(market?.appearance?.farmDepartments?.[25]).toMatchObject({
        categoryId: items[25]!.categoryId,
        featuredKey: "PRODUCT:" + items[25]!.sourceId,
      });
      expect(doc.commerce.orderingEnabled).toBe(goal === "SHOP");
    },
  );

  it("leaves merchant-authored snapshots untouched when generating another default", () => {
    const saved = createLandingPreset("editorial-studio", 1, "SHOP", null, catalog);
    const story = saved.sections
      .flatMap((section) => section.components)
      .find((b) => b.type === "MEDIA_STORY");
    if (!story || story.type !== "MEDIA_STORY") throw new Error("Missing story");
    story.content.body = "Merchant's own story";
    story.content.frames[0]!.catalogRef = { sourceType: "PRODUCT", sourceId: catalog[1]!.sourceId };
    const snapshot = structuredClone(saved);
    createLandingPreset("editorial-studio", undefined, "SHOP", null, catalog);
    expect(saved).toEqual(snapshot);
  });

  it("uses neutral generic creation copy without assuming fulfillment methods", () => {
    const text = JSON.stringify(defaultLandingSections(null, catalog));
    expect(text).not.toMatch(/pickup or delivery/i);
    expect(text).toContain("Explore our collection and contact us with any questions.");
  });
});
