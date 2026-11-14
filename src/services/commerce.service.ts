import { randomUUID } from "node:crypto";
import mongoose, { type Types } from "mongoose";
import * as v from "valibot";
import { env } from "../config/env.js";
import { assertImageReferences } from "../images/references.js";
import { catalogPrice } from "../lib/catalog-pricing.js";
import { decimal, moneyString } from "../lib/decimal.js";
import { HttpError } from "../lib/http-error.js";
import { resolveLandingAccess } from "../lib/landing-access.js";
import { alwaysAvailable, availabilityInfo, effectiveActive } from "../lib/product-availability.js";
import { inTransaction } from "../lib/transaction.js";
import { LandingVisit } from "../models/analytics.models.js";
import { Business, CatalogProduct, CustomerOrder, LandingPage, MenuItem } from "../models/index.js";
import type {
  CatalogProductInput,
  CheckoutPrepareInput,
  PublicOrderInput,
} from "../validation/commerce.js";
import {
  defaultLandingPageCommerceSettings,
  landingPageCommerceSettingsSchema,
} from "../validation/landing-page.js";
import { catalogCategories, resolveCategory } from "./catalog-category.service.js";
import { enabledDiscounts, priceCatalogProducts } from "./catalog-discount.service.js";
import {
  assertPolicyRevision,
  checkoutHash,
  checkoutPolicy,
  issueProofCapability,
  linkPaymentSubmission,
} from "./order-checkout.service.js";

export type CatalogItemReference = { sourceType: "MENU_ITEM" | "PRODUCT"; sourceId: string };

export function catalogItemKey(reference: CatalogItemReference) {
  return `${reference.sourceType}:${reference.sourceId}`;
}

function productAvailable(product: any, now = new Date()) {
  if (!effectiveActive(product, now) || !product.isOrderable) return false;
  if (product.variants?.length)
    return product.variants.some(
      (variant: any) =>
        variant.isAvailable &&
        (variant.availableQuantity === null || Number(variant.availableQuantity) > 0),
    );
  return product.availableQuantity === null || Number(product.availableQuantity) > 0;
}

function publicMenuItem(item: any) {
  const sourceId = String(item._id);
  const mediaUrls = [
    ...(item.mediaUrls ?? []),
    ...(item.googleDriveUrls ?? []),
    ...(item.googleDriveUrl ? [item.googleDriveUrl] : []),
  ];
  return {
    key: catalogItemKey({ sourceType: "MENU_ITEM", sourceId }),
    sourceType: "MENU_ITEM" as const,
    sourceId,
    name: item.name,
    description: "",
    category: item.category ?? "Food",
    categoryId: item.categoryId ? String(item.categoryId) : undefined,
    productType: "FOOD" as const,
    mediaUrls,
    price: item.sellingPricePerServing,
    variants: [],
    isFeatured: false,
    isAvailable: item.isAvailable === true,
  };
}

function publicProduct(product: any, now = new Date()) {
  const sourceId = String(product._id);
  return {
    key: catalogItemKey({ sourceType: "PRODUCT", sourceId }),
    sourceType: "PRODUCT" as const,
    sourceId,
    name: product.name,
    description: product.description ?? "",
    category: product.category ?? "",
    categoryId: product.categoryId ? String(product.categoryId) : undefined,
    ...availabilityInfo(product, now),
    productType: product.productType,
    mediaUrls: product.mediaUrls ?? [],
    price: product.price ?? product.basePrice,
    originalPrice: product.originalPrice,
    discountedPrice: product.discountedPrice,
    discount: product.discount,
    variants: (product.variants ?? []).map((variant: any) => ({
      variantId: variant.variantId,
      name: variant.name,
      attributes: variant.attributes ?? [],
      price: variant.effectivePrice ?? variant.price,
      originalPrice: variant.originalPrice,
      discountedPrice: variant.discountedPrice,
      isAvailable:
        variant.isAvailable === true &&
        (variant.availableQuantity === null || Number(variant.availableQuantity) > 0),
    })),
    isFeatured: product.isFeatured === true,
    isAvailable: productAvailable(product, now),
  };
}

export async function getLandingMenuItems(businessId: Types.ObjectId) {
  return MenuItem.find({ businessId, isActive: true, showOnLandingPage: { $ne: false } })
    .select(
      "name category categoryId mediaUrls googleDriveUrl googleDriveUrls sellingPricePerServing isAvailable",
    )
    .sort({ name: 1 })
    .lean();
}

export async function getBuilderCatalogItems(
  businessId: Types.ObjectId,
  now = new Date(),
  includeScheduled = false,
) {
  const [menus, products] = await Promise.all([
    getLandingMenuItems(businessId),
    CatalogProduct.find({ businessId, ...(includeScheduled ? {} : { isActive: true }) })
      .sort({ name: 1 })
      .lean(),
  ]);
  const pricedProducts = await priceCatalogProducts(businessId, products);
  return [
    ...menus.map(publicMenuItem),
    ...pricedProducts
      .filter((p) => includeScheduled || effectiveActive(p, now))
      .map((p) => publicProduct(p, now)),
  ].sort((left, right) => left.name.localeCompare(right.name));
}

export function normalizeProductInput(input: CatalogProductInput) {
  return {
    ...input,
    variants: input.variants.map((variant) => ({
      ...variant,
      variantId: variant.variantId || randomUUID(),
    })),
  };
}

export async function createCatalogProduct(businessId: Types.ObjectId, input: CatalogProductInput) {
  await assertImageReferences(input, businessId);
  const category = await resolveCategory(businessId, "PRODUCT", input.category);
  const business = await Business.findById(businessId).select("timezone").lean();
  return CatalogProduct.create({
    ...normalizeProductInput(input),
    businessId,
    categoryId: category?._id,
    availabilitySchedule: input.availabilitySchedule ?? alwaysAvailable(business?.timezone),
    productCode: `PRD-${Date.now()}-${Math.floor(Math.random() * 10_000)}`,
  });
}

function publishedSections(snapshot: any) {
  if (Array.isArray(snapshot?.sections)) return snapshot.sections;
  return [
    { enabled: true, components: Array.isArray(snapshot?.components) ? snapshot.components : [] },
  ];
}

export function hasEnabledCatalog(snapshot: any, type: "CATALOG" | "MENU" = "CATALOG"): boolean {
  return publishedSections(snapshot).some(
    (section: any) =>
      section?.enabled !== false &&
      Array.isArray(section?.components) &&
      section.components.some(
        (component: any) => component?.enabled !== false && component?.type === type,
      ),
  );
}

export async function getPublishedCatalogItems(
  businessId: Types.ObjectId,
  snapshot: any,
  now = new Date(),
) {
  if (
    publishedSections(snapshot).some((s: any) =>
      s.components?.some((c: any) => c.content?.categoryBinding),
    )
  )
    await catalogCategories(businessId, now);
  if (hasEnabledCatalog(snapshot))
    return filterPublishedCatalogItems(snapshot, await getBuilderCatalogItems(businessId, now));
  if (hasEnabledCatalog(snapshot, "MENU")) {
    const menus = await getLandingMenuItems(businessId);
    return filterPublishedCatalogItems(snapshot, menus.map(publicMenuItem));
  }
  return [];
}

// V2 orders are limited to items exposed by enabled published catalog/menu blocks.
// Legacy pages retain their existing whole-collection behavior.
export function filterPublishedCatalogItems<
  T extends { sourceType: string; sourceId: string; categoryId?: string },
>(snapshot: any, items: T[]): T[] {
  if (
    snapshot.schemaVersion !== 2 &&
    !publishedSections(snapshot).some((s: any) =>
      s.components?.some((c: any) => c.content?.categoryBinding),
    )
  )
    return items;
  const blocks = publishedSections(snapshot)
    .filter((s: any) => s.enabled !== false)
    .flatMap((s: any) =>
      Array.isArray(s.components)
        ? s.components.filter(
            (c: any) => c.enabled !== false && (c.type === "CATALOG" || c.type === "MENU"),
          )
        : [],
    );
  return items.filter((item) =>
    blocks.some((block: any) =>
      block.content.categoryBinding
        ? (block.type === "CATALOG" || item.sourceType === "MENU_ITEM") &&
          (block.content.categoryBinding.mode === "ALL_CATEGORIES" ||
            block.content.categoryBinding.categoryIds.includes(String(item.categoryId)))
        : block.type === "CATALOG"
          ? !block.content.catalogItemRefs?.length ||
            block.content.catalogItemRefs.some(
              (r: any) => r.sourceType === item.sourceType && r.sourceId === item.sourceId,
            )
          : item.sourceType === "MENU_ITEM" &&
            (!block.content.menuItemIds?.length ||
              block.content.menuItemIds.includes(item.sourceId)),
    ),
  );
}

async function checkoutPage(slug: string) {
  const page = await LandingPage.findOne({ slug: slug.toLowerCase() }).lean();
  if (!page) throw new HttpError(404, "This page is currently unavailable");
  return page;
}

async function publishedOrderingContext(page: Awaited<ReturnType<typeof checkoutPage>>, now: Date) {
  if (!resolveLandingAccess(page, now).isAccessible)
    throw new HttpError(404, "This page is currently unavailable");
  const business = await Business.exists({ _id: page.businessId, isArchived: { $ne: true } });
  if (!business) throw new HttpError(404, "Published page was not found");
  const snapshot = page.publishedSnapshot as Record<string, unknown>;
  const commerce = v.parse(
    landingPageCommerceSettingsSchema,
    snapshot.commerce ?? defaultLandingPageCommerceSettings,
  );
  if (!commerce.orderingEnabled || (snapshot.schemaVersion === 2 && snapshot.goal !== "SHOP"))
    throw new HttpError(409, "Online ordering is currently disabled");
  return { page, commerce, snapshot };
}

function normalizedLines(lines: PublicOrderInput["items"]) {
  const grouped = new Map<string, PublicOrderInput["items"][number]>();
  for (const line of lines) {
    const key = `${line.sourceType}:${line.sourceId}:${line.variantId ?? ""}`;
    const existing = grouped.get(key);
    const quantity = (existing?.quantity ?? 0) + line.quantity;
    if (quantity > 99) throw new HttpError(422, "Order quantity cannot exceed 99 per item");
    grouped.set(key, { ...line, quantity });
  }
  return [...grouped.values()];
}

function firstMedia(item: any) {
  return item.mediaUrls?.[0] ?? item.googleDriveUrls?.[0] ?? item.googleDriveUrl ?? "";
}

async function calculateCheckout(
  { page, commerce, snapshot }: Awaited<ReturnType<typeof publishedOrderingContext>>,
  input: CheckoutPrepareInput,
  eligibilityTime: Date,
) {
  if (!commerce.fulfillmentMethods.includes(input.fulfillmentMethod))
    throw new HttpError(422, "Select an available fulfillment method");

  const allowedReferences = await getPublishedCatalogItems(
    page.businessId,
    snapshot,
    eligibilityTime,
  );
  const allowed = new Set(allowedReferences.map(catalogItemKey));
  const lines = normalizedLines(input.items);
  for (const line of lines) {
    if (!mongoose.isValidObjectId(line.sourceId)) throw new HttpError(422, "Select valid products");
    if (!allowed.has(catalogItemKey(line))) {
      if (line.sourceType === "PRODUCT") {
        const exposed = filterPublishedCatalogItems(
          snapshot,
          await getBuilderCatalogItems(page.businessId, eligibilityTime, true),
        );
        if (
          !exposed.some(
            (item) => item.sourceType === line.sourceType && item.sourceId === line.sourceId,
          )
        )
          throw new HttpError(422, "One or more products are not available from this page");
        const product = await CatalogProduct.findOne({
          _id: line.sourceId,
          businessId: page.businessId,
        }).lean();
        if (product && !effectiveActive(product, eligibilityTime))
          throw new HttpError(
            409,
            "A product is not active right now. Remove it or return during its active dates.",
            { sourceId: line.sourceId, ...availabilityInfo(product, eligibilityTime) },
            "PRODUCT_NOT_ACTIVE_NOW",
          );
      }
      throw new HttpError(422, "One or more products are not available from this page");
    }
  }

  const menuIds = lines
    .filter((line) => line.sourceType === "MENU_ITEM")
    .map((line) => line.sourceId);
  const productIds = lines
    .filter((line) => line.sourceType === "PRODUCT")
    .map((line) => line.sourceId);
  const [menus, products] = await Promise.all([
    MenuItem.find({
      _id: { $in: menuIds },
      businessId: page.businessId,
      isActive: true,
      isAvailable: true,
    }),
    CatalogProduct.find({
      _id: { $in: productIds },
      businessId: page.businessId,
      isActive: true,
      isOrderable: true,
    }),
  ]);

  const discounts = await enabledDiscounts(page.businessId, productIds);
  const pricingTime = eligibilityTime;
  const orderItems = lines.map((line) => {
    if (line.sourceType === "MENU_ITEM") {
      const menu = menus.find((candidate) => candidate.id === line.sourceId);
      if (!menu) throw new HttpError(422, "One or more menu items are unavailable");
      if (line.variantId) throw new HttpError(422, `${menu.name} does not use product variants`);
      const price = decimal(menu.sellingPricePerServing?.toString());
      return {
        sourceType: line.sourceType,
        sourceId: menu._id,
        variantId: null,
        nameSnapshot: menu.name,
        categorySnapshot: menu.category ?? "Food",
        variantSnapshot: "",
        mediaUrlSnapshot: firstMedia(menu),
        unitPrice: price.toString(),
        quantity: line.quantity,
        lineTotal: price.times(line.quantity).toString(),
      };
    }

    const product = products.find((candidate) => candidate.id === line.sourceId);
    if (product && !effectiveActive(product, eligibilityTime))
      throw new HttpError(
        409,
        "A product is not active right now",
        { sourceId: line.sourceId, ...availabilityInfo(product, eligibilityTime) },
        "PRODUCT_NOT_ACTIVE_NOW",
      );
    if (!product || !productAvailable(product, eligibilityTime))
      throw new HttpError(422, "One or more products are unavailable");
    const variants = product.variants ?? [];
    const variant = line.variantId
      ? variants.find((candidate: any) => candidate.variantId === line.variantId)
      : undefined;
    if (variants.length && !variant)
      throw new HttpError(422, `Select an option for ${product.name}`);
    if (!variants.length && line.variantId)
      throw new HttpError(422, `${product.name} does not use product variants`);
    if (
      variant &&
      (!variant.isAvailable ||
        (variant.availableQuantity !== null && Number(variant.availableQuantity) < line.quantity))
    )
      throw new HttpError(422, `${variant.name} is unavailable in the requested quantity`);
    if (
      !variant &&
      product.availableQuantity !== null &&
      Number(product.availableQuantity) < line.quantity
    )
      throw new HttpError(422, `${product.name} is unavailable in the requested quantity`);
    const promotion = discounts.get(String(product._id));
    const pricing = catalogPrice(variant?.price ?? product.basePrice, promotion, pricingTime);
    const price = decimal(pricing.price);
    return {
      sourceType: line.sourceType,
      sourceId: product._id,
      variantId: variant?.variantId ?? null,
      nameSnapshot: product.name,
      categorySnapshot: product.category ?? "",
      variantSnapshot: variant?.name ?? "",
      mediaUrlSnapshot: product.mediaUrls?.[0] ?? "",
      unitPrice: price.toString(),
      originalUnitPrice: pricing.originalPrice,
      discountAmount: pricing.discountAmount,
      discountSnapshot: pricing.active
        ? {
            promotionId: promotion._id,
            name: promotion.name,
            type: promotion.type,
            value: promotion.value,
          }
        : null,
      quantity: line.quantity,
      lineTotal: price.times(line.quantity).toString(),
    };
  });

  const subtotal = orderItems.reduce((total, item) => total.plus(item.lineTotal), decimal(0));
  const deliveryFee =
    input.fulfillmentMethod === "DELIVERY" ? decimal(commerce.deliveryFee) : decimal(0);
  const total = subtotal.plus(deliveryFee);
  const changedPrice = orderItems.some((item, index) => {
    const expected = lines[index]?.expectedUnitPrice;
    return (
      (item.sourceType === "PRODUCT" && expected === undefined) ||
      (expected !== undefined && !decimal(expected).equals(decimal(item.unitPrice)))
    );
  });
  if (
    changedPrice ||
    (input.expectedTotal !== undefined && !decimal(moneyString(input.expectedTotal)).equals(total))
  ) {
    throw new HttpError(
      409,
      "Prices changed. Review the updated cart and submit again.",
      {
        items: orderItems,
        subtotal: moneyString(subtotal),
        deliveryFee: moneyString(deliveryFee),
        total: moneyString(total),
      },
      "PRICES_CHANGED",
    );
  }
  if (subtotal.lessThan(commerce.minimumOrder))
    throw new HttpError(422, `Minimum order is ${moneyString(decimal(commerce.minimumOrder))}`);
  return {
    items: orderItems,
    subtotal: moneyString(subtotal),
    deliveryFee: moneyString(deliveryFee),
    total: moneyString(total),
  };
}

export async function paymentUploadContext(slug: string) {
  const { page } = await publishedOrderingContext(await checkoutPage(slug), new Date());
  return { page, policy: await checkoutPolicy(page.businessId, true) };
}

export async function preparePublicCheckout(slug: string, input: CheckoutPrepareInput) {
  const now = new Date();
  const context = await publishedOrderingContext(await checkoutPage(slug), now);
  const { subtotal, deliveryFee, total } = await calculateCheckout(context, input, now);
  const policy = await checkoutPolicy(context.page.businessId, true);
  return {
    subtotal,
    deliveryFee,
    total,
    policy,
    capability: policy.requirePaymentProof
      ? issueProofCapability(context.page, input.idempotencyKey, policy.revision)
      : null,
  };
}

export async function createPublicOrder(slug: string, input: PublicOrderInput) {
  const eligibilityTime = new Date();
  const page = await checkoutPage(slug);
  const { capability: _capability, ...evidence } = input.paymentSubmission ?? {};
  const requestFingerprint = checkoutHash({
    ...input,
    analyticsSessionId: undefined,
    expectedPolicyRevision: undefined,
    paymentSubmission: input.paymentSubmission ? evidence : undefined,
  });
  const scope = { businessId: page.businessId, idempotencyKey: input.idempotencyKey };
  async function existingOrder() {
    const existing = await CustomerOrder.findOne(scope).select("+requestFingerprint");
    if (!existing) return null;
    if (
      String(existing.landingPageId) !== String(page._id) ||
      (existing.requestFingerprint && existing.requestFingerprint !== requestFingerprint)
    )
      throw new HttpError(
        409,
        "This order request has already been used.",
        undefined,
        "IDEMPOTENCY_CONFLICT",
      );
    return { order: existing, created: false };
  }
  const existing = await existingOrder();
  if (existing) return existing;
  const context = await publishedOrderingContext(page, eligibilityTime);
  const policy = await checkoutPolicy(page.businessId, true);
  assertPolicyRevision(input.expectedPolicyRevision, policy);
  if (policy.requireCustomerEmail && !input.customer.email)
    throw new HttpError(
      422,
      "Enter your email address before placing this order.",
      undefined,
      "CUSTOMER_EMAIL_REQUIRED",
    );
  if (policy.requirePaymentProof) {
    if (
      !policy.methods.some((method) => method.method === input.paymentMethod) ||
      !input.paymentSubmission
    )
      throw new HttpError(
        422,
        "Select a payment method, enter its details, and upload a screenshot.",
        undefined,
        "PAYMENT_PROOF_REQUIRED",
      );
  } else if (
    input.paymentSubmission ||
    !context.commerce.paymentMethods.some((method) => method === input.paymentMethod)
  ) {
    throw new HttpError(422, "Select an available payment method");
  }
  const totals = await calculateCheckout(context, input, eligibilityTime);
  try {
    const visit = input.analyticsSessionId
      ? await LandingVisit.findOne({
          businessId: page.businessId,
          landingPageId: page._id,
          sessionId: input.analyticsSessionId,
          lastSeenAt: { $gte: new Date(Date.now() - 1800000) },
        }).lean()
      : null;
    const { firstName, middleName, lastName, suffix } = input.customer;
    const orderData = {
      businessId: page.businessId,
      landingPageId: page._id,
      orderNumber: `WEB-${Date.now()}-${Math.floor(Math.random() * 10_000)}`,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint,
      sourceSlugSnapshot: page.slug,
      analyticsSessionId: visit?.sessionId ?? null,
      emailNotificationPending: env.ORDER_EMAIL_INBOX_ENABLED === "true",
      customer: {
        ...input.customer,
        name: [firstName, middleName, lastName, suffix].filter(Boolean).join(" "),
      },
      fulfillmentMethod: input.fulfillmentMethod,
      deliveryAddress: input.deliveryAddress,
      paymentMethod: input.paymentMethod,
      ...totals,
      customerNotes: input.customerNotes,
      status: "PENDING",
      statusHistory: [{ status: "PENDING", changedAt: new Date(), note: "Order submitted" }],
    };
    if (policy.requirePaymentProof) {
      return await inTransaction(async () => {
        const previous = await existingOrder();
        if (previous) return previous;
        assertPolicyRevision(policy.revision, await checkoutPolicy(page.businessId, true));
        const _id = new mongoose.Types.ObjectId();
        const paymentSubmission = await linkPaymentSubmission(
          page,
          policy,
          input,
          totals.total,
          _id,
        );
        const order = await CustomerOrder.create({ ...orderData, _id, paymentSubmission });
        return { order, created: true };
      });
    }
    assertPolicyRevision(policy.revision, await checkoutPolicy(page.businessId, true));
    const order = await CustomerOrder.create(orderData);
    return { order, created: true };
  } catch (error: any) {
    if (error?.code === 11000) {
      const duplicate = await existingOrder();
      if (duplicate) return duplicate;
    }
    throw error;
  }
}

async function reserveOrderStock(order: any) {
  for (const item of order.items) {
    if (item.sourceType === "MENU_ITEM") {
      const available = await MenuItem.exists({
        _id: item.sourceId,
        businessId: order.businessId,
        isActive: true,
        isAvailable: true,
      });
      if (!available) throw new HttpError(422, `${item.nameSnapshot} is no longer available`);
      continue;
    }
    const product = await CatalogProduct.findOne({
      _id: item.sourceId,
      businessId: order.businessId,
      isActive: true,
      isOrderable: true,
    });
    if (!product) throw new HttpError(422, `${item.nameSnapshot} is no longer available`);
    if (item.variantId) {
      const variant = product.variants.find(
        (candidate: any) => candidate.variantId === item.variantId,
      );
      if (!variant?.isAvailable)
        throw new HttpError(422, `${item.nameSnapshot} ${item.variantSnapshot} is unavailable`);
      if (variant.availableQuantity !== null) {
        const updated = await CatalogProduct.updateOne(
          {
            _id: product._id,
            businessId: order.businessId,
            variants: {
              $elemMatch: {
                variantId: item.variantId,
                isAvailable: true,
                availableQuantity: { $gte: item.quantity },
              },
            },
          },
          { $inc: { "variants.$[variant].availableQuantity": -item.quantity } },
          { arrayFilters: [{ "variant.variantId": item.variantId }] },
        );
        if (!updated.modifiedCount)
          throw new HttpError(422, `${item.nameSnapshot} is unavailable in that quantity`);
      }
    } else if (product.availableQuantity !== null) {
      const updated = await CatalogProduct.updateOne(
        {
          _id: product._id,
          businessId: order.businessId,
          availableQuantity: { $gte: item.quantity },
        },
        { $inc: { availableQuantity: -item.quantity } },
      );
      if (!updated.modifiedCount)
        throw new HttpError(422, `${item.nameSnapshot} is unavailable in that quantity`);
    }
  }
}

async function restoreStock(
  businessId: Types.ObjectId,
  items: Array<{ productId: Types.ObjectId; variantId?: string; quantity: number }>,
) {
  for (const item of items) {
    if (item.variantId)
      await CatalogProduct.updateOne(
        { _id: item.productId, businessId },
        { $inc: { "variants.$[variant].availableQuantity": item.quantity } },
        { arrayFilters: [{ "variant.variantId": item.variantId }] },
      );
    else
      await CatalogProduct.updateOne(
        { _id: item.productId, businessId },
        { $inc: { availableQuantity: item.quantity } },
      );
  }
}

async function restoreOrderStock(order: any) {
  const items = order.items
    .filter((item: any) => item.sourceType === "PRODUCT")
    .map((item: any) => ({
      productId: item.sourceId,
      variantId: item.variantId ?? undefined,
      quantity: item.quantity,
    }));
  for (const item of items) {
    const product = await CatalogProduct.findOne({
      _id: item.productId,
      businessId: order.businessId,
    }).select("availableQuantity variants");
    if (!product) continue;
    if (item.variantId) {
      const variant = product.variants.find(
        (candidate: any) => candidate.variantId === item.variantId,
      );
      if (variant?.availableQuantity !== null) await restoreStock(order.businessId, [item]);
    } else if (product.availableQuantity !== null) await restoreStock(order.businessId, [item]);
  }
}

const transitions: Record<string, string[]> = {
  PENDING: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PROCESSING", "CANCELLED"],
  PROCESSING: ["READY", "CANCELLED"],
  READY: ["COMPLETED", "CANCELLED"],
};

export function isOrderTransitionAllowed(current: string, next: string) {
  return transitions[current]?.includes(next) === true;
}

async function updateOrderStatusInTransaction(
  businessId: Types.ObjectId,
  userId: Types.ObjectId,
  orderId: string,
  input: { status: string; note?: string; cancellationReason?: string },
) {
  if (!mongoose.isValidObjectId(orderId)) throw new HttpError(400, "Invalid order id");
  const current = await CustomerOrder.findOne({ _id: orderId, businessId });
  if (!current) throw new HttpError(404, "Order was not found");
  if (!isOrderTransitionAllowed(current.status, input.status))
    throw new HttpError(409, `Order cannot move from ${current.status} to ${input.status}`);
  if (input.status === "CANCELLED" && !input.cancellationReason?.trim())
    throw new HttpError(422, "Enter a cancellation reason");
  const lock = randomUUID();
  const order = await CustomerOrder.findOneAndUpdate(
    {
      _id: orderId,
      businessId,
      status: current.status,
      transitionLock: null,
    },
    { $set: { transitionLock: lock } },
    { new: true },
  );
  if (!order) throw new HttpError(409, "This order is already being updated");

  if (input.status === "CONFIRMED") {
    await reserveOrderStock(order);

    order.stockReserved = true;
    order.confirmedAt = new Date();
  }
  if (input.status === "CANCELLED") {
    if (order.stockReserved) {
      await restoreOrderStock(order);
    }
    order.stockReserved = false;
    order.cancellationReason = input.cancellationReason?.trim() ?? "";
    order.cancelledAt = new Date();
  }
  if (input.status === "COMPLETED") {
    order.completedAt = new Date();
    order.stockReserved = false;
  }
  order.status = input.status;
  order.transitionLock = null;
  order.statusHistory.push({
    status: input.status,
    changedAt: new Date(),
    changedByUserId: userId,
    note: input.note?.trim() ?? input.cancellationReason?.trim() ?? "",
  });
  await order.save();
  return order;
}

export const updateOrderStatus = (...args: Parameters<typeof updateOrderStatusInTransaction>) =>
  inTransaction(() => updateOrderStatusInTransaction(...args));
