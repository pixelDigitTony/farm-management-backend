import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { HttpError } from "../lib/http-error.js";
import {
  defaultLandingPageCommerceSettings,
  type LandingPageVariantInput,
  landingPageVariantUpdateSchema,
  type templateIds,
} from "../validation/landing-page.js";
import pack from "./landing-assets.json" with { type: "json" };
import { createSection } from "./landing-page-template.js";

type TemplateId = (typeof templateIds)[number];
type Goal = "SHOP" | "CATALOG" | "INQUIRY";
type Block = LandingPageVariantInput["sections"][number]["components"][number];
type Business = {
  businessName?: string;
  karenderiya?: { address?: string };
  piggery?: { address?: string };
} | null;
type CatalogItem = {
  sourceType: "MENU_ITEM" | "PRODUCT";
  sourceId: string;
  name: string;
  mediaUrls: string[];
  isAvailable: boolean;
  isFeatured: boolean;
  effectiveActive?: boolean;
  categoryId?: string;
  category?: string;
};
const definitions = [
  {
    id: "bold-market",
    revision: 2,
    name: "Bold Market",
    description: "Warm color, a layered product hero and a story that leads into your collection.",
    category: "Food · Products",
    goal: "SHOP",
    sceneId: "market-background",
    preview: "market-hero",
    sections: [
      "Welcome",
      "Highlights",
      "Collection",
      "Our craft",
      "Serving story",
      "Questions",
      "Contact",
    ],
  },
  {
    id: "editorial-studio",
    revision: 2,
    name: "Editorial Studio",
    description: "An expressive collage, selectable lookbook and bold collection rail.",
    category: "Fashion · Accessories",
    goal: "SHOP",
    sceneId: "studio-background",
    preview: "studio-portrait",
    sections: ["Welcome", "Lookbook", "Collection", "Materials", "Contact"],
  },
  {
    id: "architectural-escape",
    revision: 2,
    name: "Architectural Escape",
    description: "An expansive landscape, inside-outside story and an inquiry-led showcase.",
    category: "Property · Services",
    goal: "INQUIRY",
    sceneId: "haven-scenery",
    preview: "haven-3d-exterior",
    sections: ["Welcome", "Details", "Inside and outside", "Offerings", "Gallery", "Contact"],
  },
  {
    id: "everyday-boutique",
    revision: 3,
    name: "Boutique Classic",
    description:
      "An opening photo fan, expressive lookbook motion, product covers and customer stories.",
    category: "Boutique · Retail",
    goal: "SHOP",
    sceneId: "boutique-background",
    preview: "boutique-red",
    sections: [
      "Welcome",
      "Featured arrivals",
      "Highlights",
      "Customer stories",
      "Collection close",
      "Contact",
    ],
  },
  {
    id: "farm-and-market",
    revision: 2,
    name: "Farm & Market",
    description:
      "An illustrated farm map, dynamic overhead market counters with selectable board, tray and basket frames, a turning 3-roast rotisserie and an inline receipt basket.",
    category: "Community · Commerce",
    goal: "SHOP",
    sceneId: "farm-scenery",
    preview: "farm-3d-landscape",
    orderingPreview: "market-ribs",
    sections: ["Welcome", "Market & order", "Contact"],
  },
] as const;
export const landingTemplates = definitions.map((d) => ({
  ...d,
  revision: d.revision + (d.id === "everyday-boutique" || d.id === "farm-and-market" ? 2 : 1),
  preview: `/landing-assets/previews/${d.id}.webp`,
  mobilePreview:
    d.id === "farm-and-market"
      ? "/landing-assets/previews/farm-and-market-mobile.webp"
      : pack.scenes.find((s) => s.id === d.sceneId)!.mobilePoster,
  orderingPreview:
    "orderingPreview" in d ? "/landing-assets/previews/farm-and-market-ordering.webp" : undefined,
}));
export const landingScenes = pack.scenes;
const palettes: Record<TemplateId, string[]> = {
  "bold-market": ["#701E26", "#FFF4DF", "#FFFFFF", "#242019", "#DC4028"],
  "editorial-studio": ["#2447D8", "#F5F1EB", "#E8DFF0", "#171719", "#DDF16D"],
  "architectural-escape": ["#315638", "#F5F3EC", "#FFFFFF", "#202D26", "#D8C5A4"],
  "everyday-boutique": ["#EC8C7D", "#F7F1E1", "#FFFFFF", "#151713", "#F2D5CB"],
  "farm-and-market": ["#315638", "#F6F3E7", "#FFFFFF", "#252525", "#D6D6CD"],
};
function media(id: keyof typeof pack.assets) {
  const a = pack.assets[id];
  return { url: a.url, alt: a.alt, focalPoint: a.focalPoint, aspectRatio: "AUTO" as const };
}
export function createLandingPreset(
  id: TemplateId,
  revision: number | undefined,
  goal: Goal | undefined,
  business: Business,
  catalog: CatalogItem[],
): LandingPageVariantInput {
  const definition = definitions.find((d) => d.id === id);
  if (!definition) throw new HttpError(422, "Unknown landing template");
  const motionRevision = definition.revision + 1;
  const latestRevision =
    motionRevision + (id === "everyday-boutique" || id === "farm-and-market" ? 1 : 0);
  const rev = revision ?? latestRevision;
  const lookbook = id === "everyday-boutique" && rev === 5;
  const farmMarket = id === "farm-and-market" && rev === 4;
  if (!Number.isInteger(rev) || rev < 1 || rev > latestRevision)
    throw new HttpError(422, "Unsupported template revision");
  const active = catalog
    .filter((i) => i.isAvailable)
    .sort((a, b) => Number(b.isFeatured) - Number(a.isFeatured));
  const resolvedGoal =
    goal ?? (definition.goal === "SHOP" && !active.length ? "CATALOG" : definition.goal);
  const brand = business?.businessName?.slice(0, 120) || "Our business";
  const [primaryColor, backgroundColor, surfaceColor, textColor, accentColor] = farmMarket
    ? (["#103F30", "#FFF8E6", "#FFFCF0", "#103F30", "#B83217"] as const)
    : (palettes[id] as [string, string, string, string, string]);
  const background = {
    mode: "THREE_D" as const,
    color: backgroundColor,
    threeD: {
      sceneId: definition.sceneId,
      sceneRevision: 1 as const,
      cameraPreset: "DESKTOP" as const,
      motion: "SUBTLE" as const,
      overlayOpacity: id === "architectural-escape" || id === "farm-and-market" ? 0.3 : 0,
    },
  };
  const theme = {
    primaryColor,
    backgroundColor,
    surfaceColor,
    textColor,
    accentColor,
    mutedTextColor: farmMarket ? "#445D50" : "#5C5A54",
    borderColor: "#D6D6CD",
    fontStyle: "MODERN" as const,
    buttonStyle: id === "everyday-boutique" ? ("ROUNDED" as const) : ("PILL" as const),
    displayFont:
      id === "architectural-escape" || id === "farm-and-market"
        ? ("EDITORIAL_SERIF" as const)
        : id === "bold-market" || id === "everyday-boutique"
          ? ("DISPLAY_CONDENSED" as const)
          : ("MODERN_GROTESK" as const),
    bodyFont: "APP_SANS" as const,
    contentMaxWidth: farmMarket ? (1440 as const) : (1280 as const),
    motionLevel: lookbook || farmMarket ? ("EXPRESSIVE" as const) : ("SUBTLE" as const),
    ...(lookbook ? { motionStyle: "BOUTIQUE_LOOKBOOK" as const } : {}),
    ...(farmMarket ? { motionStyle: "FARM_MARKET" as const } : {}),
    ...(rev >= definition.revision ? { background } : {}),
  };
  const sections: LandingPageVariantInput["sections"] = [];
  const block = (
    type: Block["type"],
    content: unknown,
    appearance?: Block["appearance"],
    motion?: Block["motion"],
  ) =>
    ({
      id: randomUUID(),
      type,
      enabled: true,
      width: "FULL",
      content,
      appearance,
      motion:
        lookbook || farmMarket
          ? undefined
          : motion && rev === motionRevision
            ? {
                ...motion,
                durationMs: type === "HERO" ? 1800 : type === "MEDIA_STORY" ? 1600 : 1500,
                mobile: "SUBTLE",
              }
            : motion,
    }) as Block;
  const add = (
    name: string,
    anchor: string,
    components: Block[],
    options: Partial<LandingPageVariantInput["sections"][number]> = {},
  ) => {
    const s = createSection(name, components, { id: anchor, anchor, ...options });
    sections.push(s);
    return s;
  };
  const target = (sectionId: string) => ({ kind: "SECTION" as const, sectionId });
  const action = (label: string, sectionId: string) => ({ label, target: target(sectionId) });
  const reveal = {
    preset: "REVEAL" as const,
    intensity: "SUBTLE" as const,
    durationMs: 450,
    mobile: "STATIC" as const,
  };
  const contact = block("CONTACT", {
    heading: "Visit or contact us",
    body: "Tell us what you are looking for.",
    address: (business?.karenderiya?.address || business?.piggery?.address || "").slice(0, 300),
    phone: "",
    email: "",
    hours: "",
    facebookUrl: "",
    instagramUrl: "",
    mapUrl: "",
  });
  const collectionAnchor = id === "farm-and-market" ? "order" : "collection";
  const farmCategories = farmMarket
    ? Array.from(
        new Map(
          catalog
            .filter((item) => item.effectiveActive !== false && item.categoryId && item.category)
            .map((item) => [item.categoryId!, item.category!]),
        ).entries(),
      )
    : [];
  const farmVessels = ["CUTTING_BOARD", "CHAFING_DISH", "BASKET"] as const;
  const farmDepartments = farmCategories.slice(0, 200).map(([categoryId], index) => {
    const featured = active.find(
      (item) => item.categoryId === categoryId && item.effectiveActive !== false && item.isFeatured,
    );
    return {
      categoryId,
      vessel: farmVessels[index % farmVessels.length]!,
      ...(featured ? { featuredKey: `${featured.sourceType}:${featured.sourceId}` } : {}),
    };
  });
  const farmMapPins = farmMarket
    ? [
        ...(farmCategories[0]
          ? [
              {
                id: "pin-first",
                label: farmCategories[0][1].slice(0, 40),
                icon: "pig" as const,
                x: 22,
                y: 45,
                mobileX: 24,
                mobileY: 55,
                target: { kind: "CATEGORY" as const, categoryId: farmCategories[0][0] },
              },
            ]
          : []),
        {
          id: "pin-kitchen",
          label: "Farm kitchen",
          icon: "fire" as const,
          x: 79,
          y: 49,
          mobileX: 75,
          mobileY: 57,
          target: { kind: "KITCHEN" as const },
        },
        ...(farmCategories[2]
          ? [
              {
                id: "pin-third",
                label: farmCategories[2][1].slice(0, 40),
                icon: "sprout" as const,
                x: 54,
                y: 78,
                mobileX: 59,
                mobileY: 82,
                target: { kind: "CATEGORY" as const, categoryId: farmCategories[2][0] },
              },
            ]
          : []),
      ]
    : undefined;
  const nav = farmMarket
    ? [action("Market", collectionAnchor), action("Contact", "contact")]
    : [action("Explore", collectionAnchor), action("Contact", "contact")];
  add(
    "Header",
    "site-header",
    [
      block("HEADER", {
        brand,
        tagline: farmMarket ? "Farm & Market" : "",
        navigation: nav,
        messagingUrl: "",
        showSearch: resolvedGoal !== "INQUIRY",
        showCart: resolvedGoal === "SHOP",
      }),
    ],
    { padding: farmMarket ? "NONE" : "SMALL", gap: "NONE" },
  );
  const layouts = {
    "bold-market": "POSTER",
    "editorial-studio": "COLLAGE",
    "architectural-escape": "ARCHITECTURAL",
    "everyday-boutique": "PHOTO_STRIP",
    "farm-and-market": "LANDSCAPE_BANNER",
  } as const;
  const titles = {
    "bold-market": "Good things. Great taste.",
    "editorial-studio": "Make it your own.",
    "architectural-escape": "A place for what's next.",
    "everyday-boutique": "Your next favorite.",
    "farm-and-market": farmMarket ? "From our farm\nto your table." : "Rooted in our community.",
  };
  const hero = block(
    "HERO",
    {
      eyebrow: farmMarket ? "" : brand,
      title: titles[id],
      body: farmMarket ? "" : "Discover our collection and the story behind it.",
      mediaUrl: "",
      primaryLabel:
        resolvedGoal === "INQUIRY"
          ? "Get in touch"
          : farmMarket
            ? "Shop the market"
            : "Explore collection",
      primaryUrl: resolvedGoal === "INQUIRY" ? "#contact" : `#${collectionAnchor}`,
      secondaryLabel: farmMarket
        ? ""
        : resolvedGoal === "INQUIRY"
          ? "Explore offerings"
          : "Get in touch",
      secondaryUrl: farmMarket
        ? ""
        : resolvedGoal === "INQUIRY"
          ? `#${collectionAnchor}`
          : "#contact",
      missionText: farmMarket ? "" : "Discover what we offer, directly from our business.",
      media:
        id === "editorial-studio"
          ? media("studio-portrait")
          : farmMarket
            ? {
                url: "/landing-assets/web/farm-and-market/valley.webp",
                mobileUrl: "/landing-assets/web/farm-and-market/valley-phone.webp",
                alt: "The farm, vegetable patch and kitchen in a valley lined with coconut palms",
                focalPoint: { x: 0.5, y: 0.5 },
                aspectRatio: "WIDE" as const,
              }
            : undefined,
      mapPins: farmMapPins,
      stripMedia:
        id === "everyday-boutique"
          ? ["boutique-red", "boutique-dots", "boutique-pink", "boutique-sequin"].map((x) =>
              media(x as keyof typeof pack.assets),
            )
          : undefined,
      layers:
        id === "bold-market"
          ? [
              { id: "board", media: media("market-board"), depth: "SUBJECT" },
              { id: "herbs", media: media("market-herbs"), depth: "FOREGROUND" },
            ]
          : id === "editorial-studio"
            ? [{ id: "bag", media: media("studio-bag"), depth: "FOREGROUND" }]
            : undefined,
    },
    { layout: layouts[id], panelPlacement: "OVERLAP" },
    {
      preset: id === "everyday-boutique" || id === "farm-and-market" ? "REVEAL" : "PARALLAX",
      intensity: "SUBTLE",
      durationMs: 500,
      mobile: "STATIC",
    },
  );
  add("Welcome", "welcome", [hero], {
    layoutVariant: "HERO",
    contentWidth: id === "everyday-boutique" || id === "farm-and-market" ? "FULL" : "WIDE",
    padding: id === "everyday-boutique" || farmMarket ? "NONE" : "LARGE",
  });
  const catalogBlock = block(
    "CATALOG",
    {
      heading:
        id === "everyday-boutique"
          ? "Featured arrivals"
          : farmMarket
            ? "Featured products"
            : id === "farm-and-market"
              ? "Order from our collection"
              : "Explore the collection",
      body: "",
      ...(farmMarket ? { categoryBinding: { mode: "ALL_CATEGORIES" as const } } : {}),
      catalogItemRefs: farmMarket
        ? []
        : active.slice(0, 24).map(({ sourceType, sourceId }) => ({ sourceType, sourceId })),
      columns: id === "everyday-boutique" ? 2 : 3,
      displayMode: id === "editorial-studio" || farmMarket ? "HORIZONTAL" : "VERTICAL",
    },
    {
      ...(farmMarket ? { layout: "RAIL" as const, showDirectory: true } : {}),
      cardLayout:
        id === "everyday-boutique" ? "BOUTIQUE" : farmMarket ? "OVERHEAD_MARKET" : "STANDARD",
      ...(farmMarket
        ? {
            farmDepartments,
            farmRotisserie: {
              enabled: true,
              categoryId: farmCategories[1]?.[0] ?? "",
              heading: "Lechon",
              headingAccent: "on the spit.",
              hint: "Drag the rotisserie or tap for a quarter turn.",
              actionLabel: "",
              posterUrl: "/landing-assets/web/farm-and-market/lechon-poster.webp",
              turnSheetUrl: "/landing-assets/web/farm-and-market/lechon-turn.webp",
              hearthUrl: "/landing-assets/web/farm-and-market/hearth.webp",
            },
          }
        : {}),
      showQuickView: true,
      showShopNow: id === "everyday-boutique",
      showAddToCart: true,
      orderPresentation: id === "farm-and-market" ? "INLINE_SUMMARY" : "DEFAULT",
      addLabel: farmMarket ? "Add" : "Add to cart",
      shopLabel: "Shop now",
      quickLabel: "Quick view",
    },
  );
  const features = () =>
    block("FEATURES", {
      heading: id === "farm-and-market" ? "Made for our community" : "Explore with confidence",
      items: [
        {
          id: randomUUID(),
          icon: "heart",
          title: "Our collection",
          body: "Discover the products and services we offer.",
        },
        {
          id: randomUUID(),
          icon: "package",
          title: "Your questions",
          body: "Contact us to find the option that suits you.",
        },
      ],
    });
  const story = (
    heading: string,
    ids: (keyof typeof pack.assets)[],
    layout: "STORY" | "PORTAL" | "LOOKBOOK",
    preset: "IMAGE_REVEAL" | "STICKY_STORY" = "IMAGE_REVEAL",
  ) =>
    block(
      "MEDIA_STORY",
      {
        heading,
        body: "Explore the details.",
        frames: ids.map((x) => ({
          id: randomUUID(),
          media: media(x),
          caption: "",
        })),
        action: action("Explore more", collectionAnchor),
      },
      { layout },
      { preset, intensity: "SUBTLE", durationMs: 600, mobile: "STATIC" },
    );
  const offerings = block(
    "SHOWCASE",
    {
      heading: id === "farm-and-market" ? "Featured products" : "Our offerings",
      body:
        id === "farm-and-market"
          ? "Explore our collection."
          : "Discover the option that suits you.",
      items: active.slice(0, id === "farm-and-market" ? 3 : 6).map((i) => ({
        id: randomUUID(),
        title: i.name,
        body: "",
        media: i.mediaUrls[0]
          ? {
              url: i.mediaUrls[0],
              alt: i.name,
              focalPoint: { x: 0.5, y: 0.5 },
              aspectRatio: "LANDSCAPE",
            }
          : undefined,
        attributes: [],
        actions: [
          action(
            resolvedGoal === "INQUIRY" ? "Contact us" : "Browse collection",
            resolvedGoal === "INQUIRY" ? "contact" : collectionAnchor,
          ),
        ],
      })),
    },
    {
      layout: id === "farm-and-market" ? "OFFERING_PATHS" : "GRID",
      showNumbers: id === "farm-and-market",
    },
    reveal,
  );
  if (id === "bold-market") {
    add("Highlights", "highlights", [features()], { padding: "SMALL" });
    add("Collection", collectionAnchor, [catalogBlock]);
    add("Our craft", "craft", [
      story("The details make the difference", ["market-craft"], "STORY"),
    ]);
    add("Serving story", "serving", [
      story("Made to be shared", ["market-hero", "market-craft"], "STORY", "STICKY_STORY"),
    ]);
  }
  if (id === "editorial-studio") {
    add("Lookbook", "lookbook", [
      story("Find your own rhythm", ["studio-portrait", "studio-linen"], "LOOKBOOK"),
    ]);
    add("Collection", collectionAnchor, [catalogBlock]);
    add("Materials", "materials", [story("A closer look", ["studio-material"], "STORY")]);
  }
  if (id === "architectural-escape") {
    add("Details", "details", [features()], { padding: "SMALL" });
    add("Inside and outside", "portal", [
      story(
        "See a different perspective",
        ["haven-3d-exterior", "haven-3d-interior", "haven-3d-courtyard"],
        "PORTAL",
      ),
    ]);
    add("Offerings", collectionAnchor, [offerings]);
    add("Gallery", "gallery", [
      block(
        "GALLERY",
        {
          heading: "Take a closer look",
          mediaUrls: [],
          media: ["haven-3d-exterior", "haven-3d-interior", "haven-3d-courtyard"].map((x) =>
            media(x as keyof typeof pack.assets),
          ),
          columns: 3,
        },
        { layout: "GRID" },
      ),
    ]);
  }
  if (id === "everyday-boutique") {
    add("Featured arrivals", collectionAnchor, [catalogBlock]);
    add("Highlights", "highlights", [features()], { padding: "SMALL" });
    add(
      "Customer stories",
      "testimonials",
      [block("TESTIMONIALS", { heading: "Customer stories", displayMode: "RAIL", entries: [] })],
      { backgroundColor: accentColor },
    );
    add("Collection close", "collection-close", [
      block("CTA", {
        heading: "Shop. Discover. Make it yours.",
        body: "",
        buttonLabel: "View full collection",
        buttonUrl: `#${collectionAnchor}`,
      }),
    ]);
  }
  if (id === "farm-and-market") {
    if (farmMarket) {
      add("Market & order", collectionAnchor, [catalogBlock], {
        contentWidth: "FULL",
        padding: "NONE",
        gap: "NONE",
      });
    } else {
      add("Offerings", "offerings", [offerings]);
      add("Our promise", "promise", [features()], { padding: "SMALL" });
      add("Order", collectionAnchor, [catalogBlock]);
    }
  }
  if (id === "bold-market")
    add("Questions", "questions", [block("FAQ", { heading: "Your questions", items: [] })]);
  add("Contact", "contact", [contact]);
  add(
    "Footer",
    "site-footer",
    [
      block("FOOTER", {
        brand,
        statement: farmMarket ? "From our farm to your table." : "Discover our collection.",
        legal: "",
        links: farmMarket
          ? [action("Shop the market", collectionAnchor), action("Back to the farm", "welcome")]
          : nav,
      }),
    ],
    {
      padding: farmMarket ? "SMALL" : "LARGE",
      backgroundColor: farmMarket ? "#0D382C" : primaryColor,
      textColor: id === "everyday-boutique" ? textColor : farmMarket ? "#FFF8E6" : "#FFFFFF",
    },
  );
  if (lookbook) {
    const close = sections.find((section) => section.anchor === "collection-close");
    if (close) {
      close.backgroundColor = textColor;
      close.textColor = backgroundColor;
    }
  }
  return v.parse(landingPageVariantUpdateSchema, {
    name: definition.name,
    schemaVersion: 2,
    ...(farmMarket ? { categoryBindingVersion: 1 } : {}),
    template: { id, revision: rev },
    goal: resolvedGoal,
    theme,
    commerce: {
      ...defaultLandingPageCommerceSettings,
      orderingEnabled: resolvedGoal === "SHOP",
      ...(id === "farm-and-market" ? { contactBlockId: contact.id } : {}),
    },
    sections,
  });
}
