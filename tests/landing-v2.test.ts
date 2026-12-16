import { parse } from "valibot";
import { describe, expect, it } from "vitest";
import { createLandingPreset, landingTemplates } from "../src/services/landing-presets.js";
import {
  landingPageVariantCreateSchema,
  landingPageVariantUpdateSchema,
} from "../src/validation/landing-page.js";

const catalog = [
  {
    sourceType: "PRODUCT" as const,
    sourceId: "507f1f77bcf86cd799439011",
    name: "Merchant product",
    isAvailable: true,
    isFeatured: true,
    mediaUrls: ["https://example.test/product.webp"],
  },
];
describe("Universal V2 landing documents", () => {
  it("builds every recorded revision and never invents catalog data or testimonials", () => {
    for (const t of landingTemplates)
      for (let revision = 1; revision <= t.revision; revision++) {
        const doc = createLandingPreset(
          t.id,
          revision,
          undefined,
          { businessName: "Merchant" },
          catalog,
        );
        expect(doc.schemaVersion).toBe(2);
        expect(doc.template).toEqual({ id: t.id, revision });
        expect(doc.sections.length).toBeLessThanOrEqual(20);
        expect(doc.sections.flatMap((s) => s.components).length).toBeLessThanOrEqual(30);
        expect(
          doc.sections
            .flatMap((s) => s.components)
            .filter((c) => c.type === "TESTIMONIALS")
            .every((c) => c.content.entries.length === 0),
        ).toBe(true);
        expect(
          doc.sections
            .flatMap((s) => s.components)
            .filter((c) => c.type === "CATALOG")
            .every((c) =>
              c.content.catalogItemRefs.every((r) => r.sourceId === catalog[0]!.sourceId),
            ),
        ).toBe(true);
        expect(doc.theme.background?.mode).toBe(
          revision >= (t.id === "everyday-boutique" ? 3 : 2) ? "THREE_D" : undefined,
        );
        expect(parse(landingPageVariantUpdateSchema, JSON.parse(JSON.stringify(doc)))).toEqual(doc);
      }
  });
  it("supports other industries and coherent independent conversion goals", () => {
    for (const t of landingTemplates)
      for (const goal of ["SHOP", "CATALOG", "INQUIRY"] as const) {
        const doc = createLandingPreset(
          t.id,
          undefined,
          goal,
          { businessName: "Universal apparel" },
          catalog,
        );
        expect(doc.goal).toBe(goal);
        expect(doc.commerce.orderingEnabled).toBe(goal === "SHOP");
        expect(doc.sections[0]?.components[0]?.type).toBe("HEADER");
        expect(doc.sections.at(-1)?.components.at(-1)?.type).toBe("FOOTER");
      }
    expect(createLandingPreset("bold-market", undefined, undefined, null, []).goal).toBe("CATALOG");
    const invalid = createLandingPreset("bold-market", undefined, "CATALOG", null, catalog);
    invalid.commerce.orderingEnabled = true;
    expect(() => parse(landingPageVariantUpdateSchema, invalid)).toThrow();
  });
  it("retains inactive background preferences and product bindings on mode changes", () => {
    const doc = createLandingPreset("everyday-boutique", undefined, "SHOP", null, catalog);
    const before = structuredClone(doc.sections);
    doc.theme.background!.image = {
      url: "/api/images/507f1f77bcf86cd799439011",
      alt: "Merchant backdrop",
      focalPoint: { x: 0.2, y: 0.7 },
      aspectRatio: "WIDE",
    };
    for (const mode of ["IMAGE", "COLOR", "THREE_D"] as const) {
      doc.theme.background!.mode = mode;
      const saved = parse(landingPageVariantUpdateSchema, doc);
      expect(saved.theme.background?.image).toEqual(doc.theme.background!.image);
      expect(saved.theme.background?.threeD).toEqual(doc.theme.background!.threeD);
      expect(saved.sections).toEqual(before);
    }
  });
  it("rejects unsupported revisions, media, effects, unsafe links and duplicate infrastructure", () => {
    expect(() => createLandingPreset("bold-market", 4, undefined, null, catalog)).toThrow();
    expect(() =>
      parse(landingPageVariantCreateSchema, {
        name: "Test",
        duplicateFromId: "x",
        templateId: "bold-market",
      }),
    ).toThrow();
    const doc = createLandingPreset("farm-and-market", undefined, "SHOP", null, catalog);
    for (const value of [NaN, Infinity, -0.1, 1]) {
      const copy = structuredClone(doc);
      copy.theme.background!.threeD!.overlayOpacity = value;
      expect(() => parse(landingPageVariantUpdateSchema, copy)).toThrow();
    }
    const header = doc.sections[0]!.components[0]!;
    if (header.type !== "HEADER") throw new Error("Fixture");
    for (const url of [
      "javascript:alert(1)",
      "//external.test",
      "/\\external.test",
      "data:text/html,x",
    ]) {
      const copy = structuredClone(doc);
      const c = copy.sections[0]!.components[0]!;
      if (c.type === "HEADER") c.content.messagingUrl = url;
      expect(() => parse(landingPageVariantUpdateSchema, copy)).toThrow();
    }
    const duplicate = structuredClone(doc);
    duplicate.sections[1]!.components.push({ ...header, id: "duplicate-header" });
    expect(() => parse(landingPageVariantUpdateSchema, duplicate)).toThrow();
    const broken = structuredClone(doc);
    const hero = broken.sections[1]!.components[0]!;
    if (hero.type === "HERO") hero.content.primaryUrl = "#missing";
    expect(() => parse(landingPageVariantUpdateSchema, broken)).toThrow();
    const oldClient = structuredClone(doc);
    delete oldClient.schemaVersion;
    expect(() => parse(landingPageVariantUpdateSchema, oldClient)).toThrow();
  });

  it("supports Farm & Market rev 4 with dynamic per-category designs on CATALOG and MENU blocks", () => {
    const rev3 = createLandingPreset(
      "farm-and-market",
      3,
      "SHOP",
      { businessName: "Miss V" },
      catalog,
    );
    expect(rev3.theme.motionStyle).toBeUndefined();

    const rev4 = createLandingPreset(
      "farm-and-market",
      4,
      "SHOP",
      { businessName: "Miss V" },
      catalog,
    );
    expect(rev4.theme.motionStyle).toBe("FARM_MARKET");
    expect(rev4.theme.motionLevel).toBe("EXPRESSIVE");

    const catalogBlock = rev4.sections
      .flatMap((section) => section.components)
      .find((component) => component.type === "CATALOG");
    expect(catalogBlock?.appearance?.cardLayout).toBe("OVERHEAD_MARKET");
    expect(catalogBlock?.appearance?.orderPresentation).toBe("INLINE_SUMMARY");
    expect(catalogBlock?.appearance?.farmRotisserie?.enabled).toBe(true);

    // Assign 5 dynamic categories reusing the 3 designs across CATALOG and MENU blocks
    const dynamicBindings = [
      {
        categoryId: "cat-1",
        vessel: "CUTTING_BOARD" as const,
        featuredKey: "PRODUCT:507f1f77bcf86cd799439011",
      },
      { categoryId: "cat-2", vessel: "CHAFING_DISH" as const },
      { categoryId: "cat-3", vessel: "BASKET" as const },
      { categoryId: "cat-4", vessel: "CUTTING_BOARD" as const },
      { categoryId: "cat-5", vessel: "CHAFING_DISH" as const },
    ];
    if (catalogBlock?.appearance) {
      catalogBlock.appearance.farmDepartments = dynamicBindings;
      catalogBlock.appearance.farmProductCrops = [
        { productKey: "PRODUCT:507f1f77bcf86cd799439011", fit: false, x: 42, y: 58, zoom: 135 },
      ];
      catalogBlock.appearance.typography = {
        heading: { fontFamily: "FRAUNCES", fontWeight: 700 },
      };
    }
    rev4.sections[2]?.components.push({
      id: "menu-overhead",
      type: "MENU",
      enabled: true,
      width: "FULL",
      content: {
        heading: "Daily menu",
        body: "",
        menuItemIds: [],
        columns: 3,
        displayMode: "HORIZONTAL",
        categoryBinding: { mode: "ALL_CATEGORIES" },
      },
      appearance: {
        cardLayout: "OVERHEAD_MARKET",
        showDirectory: true,
        farmDepartments: [
          { categoryId: "menu-cat-a", vessel: "BASKET" },
          { categoryId: "menu-cat-b", vessel: "CHAFING_DISH" },
          { categoryId: "menu-cat-c", vessel: "CUTTING_BOARD" },
          { categoryId: "menu-cat-d", vessel: "BASKET" },
        ],
      },
    });
    expect(parse(landingPageVariantUpdateSchema, JSON.parse(JSON.stringify(rev4)))).toEqual(rev4);

    // Reject duplicate categoryId in farmDepartments
    const dupDept = structuredClone(rev4);
    const dupCatalog = dupDept.sections
      .flatMap((section) => section.components)
      .find((component) => component.type === "CATALOG");
    if (dupCatalog?.appearance) {
      dupCatalog.appearance.farmDepartments = [
        { categoryId: "cat-1", vessel: "CUTTING_BOARD" },
        { categoryId: "cat-1", vessel: "BASKET" },
      ];
    }
    expect(() => parse(landingPageVariantUpdateSchema, dupDept)).toThrow();

    // Reject out-of-range crop zoom
    const badCrop = structuredClone(rev4);
    const badCropCatalog = badCrop.sections
      .flatMap((section) => section.components)
      .find((component) => component.type === "CATALOG");
    if (badCropCatalog?.appearance) {
      badCropCatalog.appearance.farmProductCrops = [
        { productKey: "PRODUCT:1", x: 50, y: 50, zoom: 300 },
      ];
    }
    expect(() => parse(landingPageVariantUpdateSchema, badCrop)).toThrow();

    // Reject broken SECTION anchor on Hero mapPins
    const badPin = structuredClone(rev4);
    const heroBlock = badPin.sections
      .flatMap((section) => section.components)
      .find((component) => component.type === "HERO");
    if (heroBlock && heroBlock.type === "HERO") {
      heroBlock.content.mapPins = [
        {
          id: "pin-bad",
          label: "Broken",
          x: 50,
          y: 50,
          target: { kind: "SECTION", sectionId: "non-existent-section" },
        },
      ];
    }
    expect(() => parse(landingPageVariantUpdateSchema, badPin)).toThrow();
  });
});
