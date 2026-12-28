/**
 * Order fetching orchestration.
 * Handles the full flow of navigating pages and extracting order data.
 */

import { Page } from "playwright";
import { AmazonPlugin } from "../amazon/adapter";
import { OrderHeader, Payment } from "../core/types/order";
import { Money } from "../core/types/money";
import { Item } from "../core/types/item";
import { Shipment } from "../core/types/shipment";
import { Transaction } from "../core/types/transaction";
import {
  ORDER_CARD_READY_SELECTOR,
  extractOrderHeaders,
  extractOrderDetails,
  hasNextPage,
  goToNextPage,
} from "../amazon/extractors";
import { extractFromInvoice } from "../amazon/extractors/invoice";
import {
  detectBusinessAccount,
  getBusinessOrderListUrl,
  hasPaginationContainer,
  isBusinessTimePageUrl,
  selectBusinessYearFilter,
  waitForOrderCardsChange,
} from "../amazon/business";
import {
  AmazonCheckpointError,
  isAmazonCheckpointError,
  isAmazonCheckpointUrl,
} from "../amazon/checkpoint";
import { getRegionByCode } from "../amazon/regions";
import { selectFallbackItems } from "./item-reconciliation";

/**
 * Safety upper bound on order-list pagination per year (~2,000 orders/year at 10/page)
 * to prevent infinite loops if Amazon pagination controls stop advancing.
 */
export const MAX_ORDER_LIST_PAGES = 200;

/**
 * Parse invoice address lines into simple line1-line7 structure.
 */
function parseInvoiceAddressLines(lines: string[]): {
  line1?: string;
  line2?: string;
  line3?: string;
  line4?: string;
  line5?: string;
  line6?: string;
  line7?: string;
} {
  if (lines.length === 0) return {};

  // Clean each line and filter empty ones
  const cleaned = lines
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);

  return {
    line1: cleaned[0],
    line2: cleaned[1],
    line3: cleaned[2],
    line4: cleaned[3],
    line5: cleaned[4],
    line6: cleaned[5],
    line7: cleaned[6],
  };
}

/**
 * Options for fetching orders.
 */
export interface FetchOrdersOptions {
  region: string;
  year?: number;
  startDate?: string;
  endDate?: string;
  includeItems?: boolean;
  includeShipments?: boolean;
  includeTransactions?: boolean;
  /** Visit ship-track pages to get actual carrier tracking numbers (slower, ~2s per shipment) */
  fetchTrackingNumbers?: boolean;
  useInvoice?: boolean;
  maxOrders?: number;
  /** Filter to a specific order ID (for get_amazon_order_details) */
  orderId?: string;
  onProgress?: (message: string, current: number, total: number) => void;
}

/**
 * Enriched order with both header and optional details.
 * The recipient field is kept as string for simplicity.
 */
export interface EnrichedOrder extends OrderHeader {
  shippingRefund?: Money;
  gift?: Money;
  refund?: Money;
  payments?: Payment[];
  invoiceUrl?: string;
  items?: Item[];
  shipments?: Shipment[];
}

/**
 * Result of fetching orders.
 */
export interface FetchOrdersResult {
  orders: EnrichedOrder[];
  items: Item[];
  shipments: Shipment[];
  transactions: Transaction[];
  totalFound: number;
  errors: string[];
  /** True when traversal or detail extraction stopped before completing. */
  interrupted: boolean;
  /** True when Amazon redirected to a human-verification checkpoint. */
  humanVerificationRequired: boolean;
}

interface ParsedDateBound {
  year: number;
  value: number;
}

function parseIsoDateBound(value: string): ParsedDateBound | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;

  const parsedYear = Number(match[1]);
  const parsedMonth = Number(match[2]);
  const parsedDay = Number(match[3]);
  const parsedDate = new Date(0);
  parsedDate.setUTCHours(0, 0, 0, 0);
  parsedDate.setUTCFullYear(parsedYear, parsedMonth - 1, parsedDay);

  if (
    parsedYear < 1 ||
    parsedDate.getUTCFullYear() !== parsedYear ||
    parsedDate.getUTCMonth() !== parsedMonth - 1 ||
    parsedDate.getUTCDate() !== parsedDay
  ) {
    return null;
  }

  return {
    year: parsedYear,
    value: parsedYear * 10000 + parsedMonth * 100 + parsedDay,
  };
}

function dateValue(date: Date): number {
  return (
    date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate()
  );
}

const BUSINESS_HYDRATION_TIMEOUT_MS = 10000;
const BUSINESS_DEFAULT_PAGE_SIZE = 10;
const INITIAL_ORDER_LIST_READY_SELECTOR = `${ORDER_CARD_READY_SELECTOR}, .abnav-accountfor, select#timeFilterDropdown, select[name="selectedB2BGroupKey"], #signInSubmit, #ap_email`;

function checkpointError(detail: string): string {
  return new AmazonCheckpointError(detail).message;
}

function recordCheckpoint(result: FetchOrdersResult, detail: string): void {
  result.humanVerificationRequired = true;
  result.interrupted = true;
  if (!result.errors.some((error) => error.includes("human verification"))) {
    result.errors.push(checkpointError(detail));
  }
}

interface ShipmentExtractionOutcome {
  shipments: Shipment[];
  checkpoint: boolean;
}

async function extractShipmentsSafely(
  page: Page,
  plugin: AmazonPlugin,
  header: OrderHeader,
  fetchTrackingNumbers: boolean,
): Promise<ShipmentExtractionOutcome> {
  try {
    const shipments = await plugin.extractShipments(
      page,
      header,
      fetchTrackingNumbers,
    );
    return {
      shipments,
      checkpoint: isAmazonCheckpointUrl(page.url()),
    };
  } catch (error) {
    return {
      shipments: [],
      checkpoint:
        isAmazonCheckpointError(error) || isAmazonCheckpointUrl(page.url()),
    };
  }
}

function hasValidDate(header: OrderHeader): boolean {
  return Boolean(header.date && !Number.isNaN(header.date.getTime()));
}

async function navigateBusinessYearPage(
  page: Page,
  region: string,
  requestedYear: number,
  previousOrderIds: string[],
): Promise<void> {
  const businessUrl = getBusinessOrderListUrl(region, requestedYear, 1);
  console.error(
    `[fetch-orders] Navigating Amazon Business order history: ${businessUrl}`,
  );
  await page.goto(businessUrl, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  if (isAmazonCheckpointUrl(page.url())) {
    return;
  }

  if (previousOrderIds.length > 0) {
    await waitForOrderCardsChange(
      page,
      previousOrderIds,
      BUSINESS_HYDRATION_TIMEOUT_MS,
    );
  } else {
    await page
      .waitForSelector(ORDER_CARD_READY_SELECTOR, {
        timeout: BUSINESS_HYDRATION_TIMEOUT_MS,
      })
      .catch(() => {});
  }

  const changedViaDropdown = await selectBusinessYearFilter(page, requestedYear);
  if (changedViaDropdown) {
    await waitForOrderCardsChange(
      page,
      previousOrderIds,
      BUSINESS_HYDRATION_TIMEOUT_MS,
    );
  }
}

function appendInvalidDateSummary(
  result: FetchOrdersResult,
  excludedInvalidDateCount: number,
): void {
  if (excludedInvalidDateCount === 0) return;

  const orderNoun = excludedInvalidDateCount === 1 ? "order" : "orders";
  result.errors.push(
    `Excluded ${excludedInvalidDateCount} ${orderNoun} with missing or invalid dates from the bounded result.`,
  );
}

/**
 * Fetch orders from Amazon.
 */
export async function fetchOrders(
  page: Page,
  plugin: AmazonPlugin,
  options: FetchOrdersOptions,
): Promise<FetchOrdersResult> {
  const {
    region,
    year,
    startDate,
    endDate,
    includeItems = false,
    includeShipments = false,
    includeTransactions = false,
    fetchTrackingNumbers = false,
    useInvoice = true, // Default to invoice extraction (faster)
    maxOrders,
    orderId,
    onProgress,
  } = options;

  const result: FetchOrdersResult = {
    orders: [],
    items: [],
    shipments: [],
    transactions: [],
    totalFound: 0,
    errors: [],
    interrupted: false,
    humanVerificationRequired: false,
  };

  const regionConfig = getRegionByCode(region);
  if (!regionConfig) {
    result.interrupted = true;
    result.errors.push(
      `Unknown region: ${region}. Valid regions: us, uk, ca, de, fr, es, it, nl, jp, au, mx, in, ae, sa, ie, be`,
    );
    return result;
  }

  const hasStartDate = startDate !== undefined;
  const hasEndDate = endDate !== undefined;
  const parsedStartDate = hasStartDate
    ? parseIsoDateBound(startDate)
    : undefined;
  const parsedEndDate = hasEndDate ? parseIsoDateBound(endDate) : undefined;

  if (hasStartDate && !parsedStartDate) {
    result.errors.push(
      `Invalid start date: ${startDate}. Expected a valid date in YYYY-MM-DD format.`,
    );
  }
  if (hasEndDate && !parsedEndDate) {
    result.errors.push(
      `Invalid end date: ${endDate}. Expected a valid date in YYYY-MM-DD format.`,
    );
  }
  if (result.errors.length > 0) {
    result.interrupted = true;
    return result;
  }

  if (
    parsedStartDate &&
    parsedEndDate &&
    parsedStartDate.value > parsedEndDate.value
  ) {
    result.errors.push(
      `Invalid date range: start date ${startDate} is after end date ${endDate}.`,
    );
    result.interrupted = true;
    return result;
  }

  const domain = regionConfig.domain;
  const currency = regionConfig.currency || "USD";
  const currencySymbol =
    currency === "GBP" ? "£" : currency === "EUR" ? "€" : "$";

  try {
    // If specific orderId requested, skip order list and go directly to invoice/detail
    if (orderId) {
      console.error(
        `[fetch-orders] Fetching single order: ${orderId} (region: ${region})`,
      );
      onProgress?.(`Fetching order ${orderId}...`, 0, 1);

      // Create header for this order
      const header: OrderHeader = {
        id: orderId,
        orderId,
        date: null,
        total: { amount: 0, currency, currencySymbol, formatted: "" },
        detailUrl: `https://www.${domain}/gp/your-account/order-details?orderID=${orderId}`,
        platform: "amazon",
        region,
      };

      const enrichedOrder: EnrichedOrder = { ...header };

      const invoiceData = await extractFromInvoice(page, header);
      if (isAmazonCheckpointUrl(page.url())) {
        recordCheckpoint(result, `while loading order ${orderId}`);
        onProgress?.(
          "Stopped: Amazon requested human verification (checkpoint); retry after clearing it.",
          0,
          1,
        );
        return result;
      }

      // Check for error banners (e.g., "We're unable to load your order details")
      const errorBanner = await page
        .locator(
          '[data-component="errorbanner"], .a-alert-error, .a-alert-info',
        )
        .first();
      const errorBannerCount = await errorBanner.count().catch(() => 0);
      if (errorBannerCount > 0) {
        const errorText = await errorBanner
          .textContent({ timeout: 500 })
          .catch(() => "");
        if (
          errorText?.includes("unable to load") ||
          errorText?.includes("problem loading")
        ) {
          console.error(
            `[fetch-orders] Error detected: ${errorText.slice(0, 200)}`,
          );
          result.errors.push(
            `Order page error: ${errorText.slice(0, 200).trim()}`,
          );
        }
      }

      console.error(
        `[fetch-orders] Invoice data: subtotal=${invoiceData.subtotal?.formatted}, total=${invoiceData.total?.formatted}, vat=${invoiceData.vat?.formatted}, shipping=${invoiceData.shipping?.formatted}`,
      );
      if (invoiceData.subtotal) enrichedOrder.subtotal = invoiceData.subtotal;
      if (invoiceData.total) enrichedOrder.grandTotal = invoiceData.total;
      if (invoiceData.shipping) enrichedOrder.shipping = invoiceData.shipping;
      if (invoiceData.tax) enrichedOrder.tax = invoiceData.tax;
      if (invoiceData.vat) enrichedOrder.vat = invoiceData.vat;
      if (invoiceData.gift) enrichedOrder.promotion = invoiceData.gift;
      if (invoiceData.recipientName) {
        enrichedOrder.recipient = invoiceData.recipientName;
        if (invoiceData.shippingAddress) {
          const addressWithName = [
            invoiceData.recipientName,
            ...invoiceData.shippingAddress,
          ];
          enrichedOrder.shippingAddress =
            parseInvoiceAddressLines(addressWithName);
        }
      }
      if (invoiceData.payments && invoiceData.payments.length > 0) {
        enrichedOrder.payments = invoiceData.payments;
        const firstPayment = invoiceData.payments[0];
        enrichedOrder.paymentMethod = {
          type: firstPayment.method,
          lastFour: firstPayment.lastFour,
        };
      }

      if (invoiceData.items && invoiceData.items.length > 0) {
        const enrichedHeader: OrderHeader = {
          ...header,
          recipient:
            typeof enrichedOrder.recipient === "string"
              ? enrichedOrder.recipient
              : undefined,
          subtotal: enrichedOrder.subtotal,
          shipping: enrichedOrder.shipping,
          tax: enrichedOrder.tax,
          vat: enrichedOrder.vat,
          promotion: enrichedOrder.promotion,
          grandTotal: enrichedOrder.grandTotal,
          shippingAddress: enrichedOrder.shippingAddress,
          paymentMethod: enrichedOrder.paymentMethod,
        };

        const extractedItems: Item[] = invoiceData.items.map((item) => ({
          id: item.asin || item.name.slice(0, 50),
          asin: item.asin,
          name: item.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          totalPrice: {
            ...item.unitPrice,
            amount: item.unitPrice.amount * item.quantity,
            formatted: `${currencySymbol}${(item.unitPrice.amount * item.quantity).toFixed(2)}`,
          },
          url: item.asin ? `https://www.${domain}/dp/${item.asin}` : "",
          orderHeader: enrichedHeader,
          condition: item.condition,
          seller: item.seller ? { name: item.seller } : undefined,
          subscriptionFrequency: item.subscriptionFrequency,
          platformData: { source: "invoice" },
        }));
        console.error(
          `[fetch-orders] extractFromInvoice found ${extractedItems.length} items`,
        );
        enrichedOrder.items = extractedItems;
        result.items = extractedItems;
      }

      // If no items found from invoice, try the detail page
      if (result.items.length === 0 && result.errors.length === 0) {
        console.error(
          `[fetch-orders] No items from invoice, trying detail page extraction`,
        );
        await page.goto(header.detailUrl, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
        if (isAmazonCheckpointUrl(page.url())) {
          recordCheckpoint(
            result,
            `while loading detail page for order ${orderId}; stopped`,
          );
          return result;
        }
        await page
          .waitForSelector('[data-component="purchasedItems"], .a-box', {
            timeout: 2000,
          })
          .catch(() => {});

        // Check for error banners on detail page
        const detailErrorBanner = await page
          .locator(
            '[data-component="errorbanner"], .a-alert-error, .a-alert-info',
          )
          .first();
        const detailErrorCount = await detailErrorBanner.count().catch(() => 0);
        if (detailErrorCount > 0) {
          const errorText = await detailErrorBanner
            .textContent({ timeout: 500 })
            .catch(() => "");
          if (
            errorText?.includes("unable to load") ||
            errorText?.includes("problem loading")
          ) {
            console.error(
              `[fetch-orders] Detail page error: ${errorText.slice(0, 200)}`,
            );
            result.errors.push(
              `Order detail error: ${errorText.slice(0, 200).trim()}`,
            );
          }
        }

        if (result.errors.length === 0) {
          const items = await plugin.extractItems(page, header).catch(() => []);
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(
              result,
              `while extracting detail page for order ${orderId}; stopped`,
            );
            return result;
          }
          if (items.length > 0) {
            console.error(
              `[fetch-orders] Found ${items.length} items from detail page`,
            );
            enrichedOrder.items = items;
            result.items = items;
          }
        }
      }

      // Get shipments from detail page if requested
      if (includeShipments) {
        console.error(`[fetch-orders] Fetching shipments from detail page`);
        // Only navigate if not already there
        if (!page.url().includes("order-details")) {
          await page.goto(header.detailUrl, {
            waitUntil: "domcontentloaded",
            timeout: 15000,
          });
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(
              result,
              `while loading shipments page for order ${orderId}; stopped`,
            );
            return result;
          }
          await page
            .waitForSelector('[data-component="shipments"], .a-box', {
              timeout: 2000,
            })
            .catch(() => {});
        }

        const shipmentOutcome = await extractShipmentsSafely(
          page,
          plugin,
          header,
          fetchTrackingNumbers,
        );
        if (shipmentOutcome.checkpoint) {
          recordCheckpoint(
            result,
            `while extracting shipments for order ${orderId}; stopped`,
          );
          return result;
        }
        const shipments = shipmentOutcome.shipments;
        enrichedOrder.shipments = shipments;
        result.shipments = shipments;
        console.error(`[fetch-orders] Found ${shipments.length} shipments`);
      }

      // Get transactions if requested
      if (includeTransactions) {
        if (isAmazonCheckpointUrl(page.url())) {
          recordCheckpoint(
            result,
            `while loading transactions for order ${orderId}; stopped`,
          );
          return result;
        }
        const transactions = await plugin
          .extractTransactions(page, header)
          .catch(() => []);
        if (isAmazonCheckpointUrl(page.url())) {
          recordCheckpoint(
            result,
            `while extracting transactions for order ${orderId}; stopped`,
          );
          return result;
        }
        result.transactions = transactions;
        console.error(
          `[fetch-orders] Found ${transactions.length} transactions`,
        );
      }

      result.orders = [enrichedOrder];
      result.totalFound = 1;

      return result;
    }

    const isDateBounded = hasStartDate || hasEndDate;
    const years: number[] = [];

    if (parsedStartDate && parsedEndDate) {
      for (
        let requestedYear = parsedEndDate.year;
        requestedYear >= parsedStartDate.year;
        requestedYear--
      ) {
        years.push(requestedYear);
      }
    } else if (parsedStartDate) {
      for (
        let requestedYear = new Date().getFullYear();
        requestedYear >= parsedStartDate.year;
        requestedYear--
      ) {
        years.push(requestedYear);
      }
    } else if (parsedEndDate) {
      years.push(parsedEndDate.year);
    } else {
      years.push(year ?? new Date().getFullYear());
    }

    let excludedInvalidDateCount = 0;
    let reachedLimit = false;
    let isBusinessAccount = false;
    let previousYearOrderIds: string[] = [];

    for (const requestedYear of years) {
      onProgress?.(
        `Navigating to ${requestedYear} order history...`,
        result.orders.length,
        0,
      );

      if (isBusinessAccount) {
        await navigateBusinessYearPage(
          page,
          region,
          requestedYear,
          previousYearOrderIds,
        );
      } else {
        const listUrl = plugin.getOrderListUrl(region, { year: requestedYear });
        console.error(`[fetch-orders] Navigating to: ${listUrl}`);
        await page.goto(listUrl, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
        if (!isAmazonCheckpointUrl(page.url())) {
          await page
            .waitForSelector(INITIAL_ORDER_LIST_READY_SELECTOR, {
              timeout: 5000,
            })
            .catch(() => {});
        }
      }
      console.error(`[fetch-orders] Page loaded, URL: ${page.url()}`);

      if (isAmazonCheckpointUrl(page.url())) {
        recordCheckpoint(
          result,
          `while loading ${requestedYear} order history`,
        );
        appendInvalidDateSummary(result, excludedInvalidDateCount);
        result.totalFound = result.orders.length;
        onProgress?.(
          "Stopped: Amazon requested human verification (checkpoint); retry after clearing it.",
          result.orders.length,
          result.orders.length,
        );
        return result;
      }

      console.error(`[fetch-orders] Checking auth...`);
      const authStatus = await plugin.checkAuthStatus(page, region);
      console.error(
        `[fetch-orders] Auth result: ${JSON.stringify(authStatus)}`,
      );
      if (!authStatus.authenticated) {
        appendInvalidDateSummary(result, excludedInvalidDateCount);
        result.totalFound = result.orders.length;
        result.errors.push(`Not authenticated: ${authStatus.message}`);
        result.interrupted = true;
        return result;
      }

      if (!isBusinessAccount) {
        isBusinessAccount =
          Boolean(authStatus.isBusiness) || (await detectBusinessAccount(page));
        if (
          isBusinessAccount &&
          !isBusinessTimePageUrl(page.url(), requestedYear, 1)
        ) {
          await navigateBusinessYearPage(
            page,
            region,
            requestedYear,
            previousYearOrderIds,
          );
          console.error(
            `[fetch-orders] Business SPA page loaded, URL: ${page.url()}`,
          );
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(
              result,
              `while loading ${requestedYear} Business order history`,
            );
            appendInvalidDateSummary(result, excludedInvalidDateCount);
            result.totalFound = result.orders.length;
            onProgress?.(
              "Stopped: Amazon requested human verification (checkpoint); retry after clearing it.",
              result.orders.length,
              result.orders.length,
            );
            return result;
          }
        }
      }

      let pageNum = 1;
      let hasMore = true;
      let probedNextPage = false;
      const seenPageSignatures = new Set<string>();
      const seenOrderIdBatches = new Set<string>();

      while (hasMore) {
        if (isAmazonCheckpointUrl(page.url())) {
          recordCheckpoint(result, `during pagination for ${requestedYear}`);
          break;
        }
        console.error(
          `[fetch-orders] Extracting ${requestedYear} page ${pageNum}...`,
        );
        onProgress?.(
          `Extracting ${requestedYear} orders from page ${pageNum}...`,
          result.orders.length,
          0,
        );

        let pageHeaders = await extractOrderHeaders(page, region);
        if (isAmazonCheckpointUrl(page.url())) {
          recordCheckpoint(result, `during pagination for ${requestedYear}`);
          break;
        }
        // On a cold post-login load, order cards can briefly render without
        // hydrated date text; retry once before excluding all cards on the page.
        if (
          isDateBounded &&
          pageHeaders.length > 0 &&
          pageHeaders.every((header) => !hasValidDate(header))
        ) {
          await page
            .waitForSelector(ORDER_CARD_READY_SELECTOR, { timeout: 2000 })
            .catch(() => {});
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(result, `during pagination for ${requestedYear}`);
            break;
          }
          const retriedHeaders = await extractOrderHeaders(page, region);
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(result, `during pagination for ${requestedYear}`);
            break;
          }
          if (retriedHeaders.some((header) => hasValidDate(header))) {
            pageHeaders = retriedHeaders;
          }
        }
        const currentPageUrl = page.url();
        const currentOrderIds = pageHeaders.map((h) => h.id);
        console.error(
          `[fetch-orders] Found ${pageHeaders.length} orders on ${requestedYear} page ${pageNum} (URL: ${currentPageUrl})`,
        );

        if (pageHeaders.length === 0) {
          console.error(
            `[fetch-orders] Zero order cards matched on ${requestedYear} page ${pageNum} at ${currentPageUrl}`,
          );
          if (pageNum > 1) {
            if (!probedNextPage) {
              const msg = `Pagination stopped early for ${requestedYear} on page ${pageNum}: no orders extracted at ${currentPageUrl}.`;
              console.error(`[fetch-orders] ${msg}`);
              result.errors.push(msg);
              result.interrupted = true;
            }
            break;
          }
        } else {
          const orderIdsSignature = currentOrderIds.join(",");
          const pageSignature = `${currentPageUrl}::${orderIdsSignature}`;
          if (
            seenPageSignatures.has(pageSignature) ||
            seenOrderIdBatches.has(orderIdsSignature)
          ) {
            if (!probedNextPage) {
              const msg = `Pagination stopped early for ${requestedYear} on page ${pageNum}: repeated page content detected at ${currentPageUrl}.`;
              console.error(`[fetch-orders] ${msg}`);
              result.errors.push(msg);
              result.interrupted = true;
            }
            break;
          }
          seenPageSignatures.add(pageSignature);
          seenOrderIdBatches.add(orderIdsSignature);
          previousYearOrderIds = currentOrderIds;
        }
        probedNextPage = false;

        const acceptedHeaders = pageHeaders.filter((header) => {
          if (!isDateBounded) return true;

          if (!header.date || Number.isNaN(header.date.getTime())) {
            excludedInvalidDateCount++;
            return false;
          }

          const headerDateValue = dateValue(header.date);
          if (parsedStartDate && headerDateValue < parsedStartDate.value) {
            return false;
          }
          if (parsedEndDate && headerDateValue > parsedEndDate.value) {
            return false;
          }
          return true;
        });

        const remaining = maxOrders
          ? Math.max(maxOrders - result.orders.length, 0)
          : acceptedHeaders.length;
        result.orders.push(
          ...(acceptedHeaders.slice(0, remaining) as EnrichedOrder[]),
        );
        onProgress?.(
          `Found ${result.orders.length} matching orders (${requestedYear} page ${pageNum})...`,
          result.orders.length,
          0,
        );

        if (maxOrders && result.orders.length >= maxOrders) {
          reachedLimit = true;
          break;
        }

        hasMore = await hasNextPage(page);
        console.error(`[fetch-orders] Has next page: ${hasMore}`);
        if (hasMore) {
          if (pageNum >= MAX_ORDER_LIST_PAGES) {
            const msg = `Pagination stopped early for ${requestedYear}: reached maximum page limit (${MAX_ORDER_LIST_PAGES}) at ${currentPageUrl}.`;
            console.error(`[fetch-orders] ${msg}`);
            result.errors.push(msg);
            result.interrupted = true;
            break;
          }
          const navigated = isBusinessAccount
            ? await goToNextPage(page, {
                previousOrderIds: currentOrderIds,
                businessNextUrl: getBusinessOrderListUrl(
                  region,
                  requestedYear,
                  pageNum + 1,
                ),
              })
            : await goToNextPage(page);
          console.error(`[fetch-orders] Navigated to next: ${navigated}`);
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(result, `during pagination for ${requestedYear}`);
            break;
          }
          if (!navigated) {
            result.interrupted = true;
            break;
          }
          pageNum++;
        } else if (
          isBusinessAccount &&
          pageHeaders.length >= BUSINESS_DEFAULT_PAGE_SIZE &&
          !(await hasPaginationContainer(page))
        ) {
          if (pageNum >= MAX_ORDER_LIST_PAGES) {
            const msg = `Pagination stopped early for ${requestedYear}: reached maximum page limit (${MAX_ORDER_LIST_PAGES}) at ${currentPageUrl}.`;
            console.error(`[fetch-orders] ${msg}`);
            result.errors.push(msg);
            result.interrupted = true;
            break;
          }
          const nextBusinessUrl = getBusinessOrderListUrl(
            region,
            requestedYear,
            pageNum + 1,
          );
          console.error(
            `[fetch-orders] Probing next Amazon Business hash page: ${nextBusinessUrl}`,
          );
          await page.goto(nextBusinessUrl, {
            waitUntil: "domcontentloaded",
            timeout: 60000,
          });
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(result, `during pagination for ${requestedYear}`);
            break;
          }
          const changed = await waitForOrderCardsChange(
            page,
            currentOrderIds,
            BUSINESS_HYDRATION_TIMEOUT_MS,
          );
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(result, `during pagination for ${requestedYear}`);
            break;
          }
          if (!changed) break;
          hasMore = true;
          probedNextPage = true;
          pageNum++;
        }
      }

      if (reachedLimit) break;
      if (result.humanVerificationRequired) break;
    }

    if (result.humanVerificationRequired) {
      appendInvalidDateSummary(result, excludedInvalidDateCount);
      result.totalFound = result.orders.length;
      onProgress?.(
        "Stopped: Amazon requested human verification (checkpoint); retry after clearing it.",
        result.orders.length,
        result.orders.length,
      );
      return result;
    }

    appendInvalidDateSummary(result, excludedInvalidDateCount);
    result.totalFound = result.orders.length;
    const extractionMode = useInvoice ? "invoice" : "detail";
    onProgress?.(
      `Found ${result.totalFound} orders, starting ${extractionMode} extraction...`,
      0,
      result.totalFound,
    );

    // If detailed extraction requested, visit each order
    if (includeItems || includeShipments || includeTransactions) {
      const startTime = Date.now();
      let processedCount = 0;

      for (let i = 0; i < result.orders.length; i++) {
        const order = result.orders[i];

        if (isAmazonCheckpointUrl(page.url())) {
          recordCheckpoint(
            result,
            `before order ${order.id}; stopped remaining orders`,
          );
          break;
        }

        // Calculate ETA based on average time per order
        const elapsed = Date.now() - startTime;
        const avgTimePerOrder =
          processedCount > 0
            ? elapsed / processedCount
            : useInvoice
              ? 1500
              : 3000;
        const remaining = result.orders.length - i;
        const etaSeconds = Math.round((avgTimePerOrder * remaining) / 1000);
        const etaStr =
          etaSeconds > 60
            ? `~${Math.round(etaSeconds / 60)}m ${etaSeconds % 60}s`
            : `~${etaSeconds}s`;

        console.error(
          `[fetch-orders] Processing order ${i + 1}/${result.orders.length}: ${order.id} (${extractionMode} mode)`,
        );
        onProgress?.(
          `Order ${i + 1}/${result.orders.length} (${order.id}) - ETA: ${etaStr}`,
          i + 1,
          result.orders.length,
        );

        // Skip cancelled orders - they have no useful detail to extract
        const orderStatus = order.status?.label?.toLowerCase() || "";
        if (orderStatus === "cancelled") {
          console.error(`[fetch-orders] Skipping cancelled order ${order.id}`);
          order.items = [];
          processedCount++;
          continue;
        }

        // Create header for extraction functions
        let recipientStr: string | undefined;
        if (typeof order.recipient === "string") {
          recipientStr = order.recipient;
        } else if (
          order.recipient &&
          typeof order.recipient === "object" &&
          "name" in order.recipient
        ) {
          recipientStr = (order.recipient as { name: string }).name;
        }

        const header: OrderHeader = {
          id: order.id,
          orderId: order.orderId,
          date: order.date,
          total: order.total,
          detailUrl: order.detailUrl,
          invoiceUrl: order.invoiceUrl,
          recipient: recipientStr,
          platform: order.platform,
          region: order.region,
        };

        try {
          if (useInvoice) {
            // Invoice-based extraction (faster, cleaner HTML)
            console.error(
              `[fetch-orders] Using invoice extraction for ${order.id}`,
            );
            onProgress?.(
              `Order ${i + 1}/${result.orders.length} - Loading invoice...`,
              i,
              result.orders.length,
            );
            const invoiceData = await extractFromInvoice(page, header);
            if (isAmazonCheckpointUrl(page.url())) {
              recordCheckpoint(
                result,
                `on order ${order.id}; stopped remaining orders`,
              );
              break;
            }

            // Merge all invoice data into order (amounts, recipient, payments)
            if (invoiceData.subtotal) order.subtotal = invoiceData.subtotal;
            if (invoiceData.shipping) order.shipping = invoiceData.shipping;
            if (invoiceData.tax) order.tax = invoiceData.tax;
            if (invoiceData.vat) order.vat = invoiceData.vat;
            if (invoiceData.total) order.grandTotal = invoiceData.total;
            if (invoiceData.gift) order.promotion = invoiceData.gift;
            if (invoiceData.payments && invoiceData.payments.length > 0) {
              order.payments = invoiceData.payments;
              // Also set paymentMethod from first payment
              const firstPayment = invoiceData.payments[0];
              order.paymentMethod = {
                type: firstPayment.method,
                lastFour: firstPayment.lastFour,
              };
            }
            if (invoiceData.recipientName) {
              order.recipient = invoiceData.recipientName;
              if (invoiceData.shippingAddress) {
                // Prepend recipient name as line1 if address doesn't start with it
                const addressWithName = [
                  invoiceData.recipientName,
                  ...invoiceData.shippingAddress,
                ];
                order.shippingAddress =
                  parseInvoiceAddressLines(addressWithName);
              }
            }

            // Extract items from invoice if requested
            if (includeItems) {
              // Create enriched header with all order data for items
              // This includes shippingAddress, status, etc. that were merged above
              const enrichedHeader: OrderHeader = {
                id: order.id,
                orderId: order.orderId,
                date: order.date,
                total: order.total,
                detailUrl: order.detailUrl,
                recipient: recipientStr,
                status: order.status,
                platform: order.platform,
                region: order.region,
                subtotal: order.subtotal,
                shipping: order.shipping,
                tax: order.tax,
                vat: order.vat,
                promotion: order.promotion,
                grandTotal: order.grandTotal,
                shippingAddress: order.shippingAddress,
                paymentMethod: order.paymentMethod,
                subscribeAndSave: order.subscribeAndSave,
              };

              // Check if invoice has items and matches expected count from order list
              const expectedItemCount = order.itemCount || 0;
              const invoiceItemCount = invoiceData.items?.length || 0;

              const invoiceItems: Item[] = (invoiceData.items ?? []).map(
                (ii) => ({
                  id: ii.asin || ii.name.slice(0, 50),
                  asin: ii.asin,
                  name: ii.name,
                  quantity: ii.quantity,
                  unitPrice: ii.unitPrice,
                  totalPrice: {
                    ...ii.unitPrice,
                    amount: ii.unitPrice.amount * ii.quantity,
                  },
                  url: ii.asin
                    ? `https://www.${regionConfig.domain}/dp/${ii.asin}`
                    : "",
                  orderHeader: enrichedHeader,
                  condition: ii.condition,
                  seller: ii.seller ? { name: ii.seller } : undefined,
                  subscriptionFrequency: ii.subscriptionFrequency,
                  platformData: { source: "invoice" },
                }),
              );

              if (
                invoiceData.items &&
                invoiceItemCount > 0 &&
                (expectedItemCount === 0 ||
                  invoiceItemCount >= expectedItemCount)
              ) {
                // Invoice has items and count looks correct - use invoice data
                console.error(
                  `[fetch-orders] Found ${invoiceItems.length} items from invoice (expected ${expectedItemCount})`,
                );
                result.items.push(...invoiceItems);
                order.items = invoiceItems;
              } else {
                // Fallback to detail page if:
                // - Invoice extraction found no items, OR
                // - Invoice item count doesn't match expected count from order list
                console.error(
                  `[fetch-orders] Invoice has ${invoiceItemCount} items but expected ${expectedItemCount}, falling back to detail page`,
                );
                let items: Item[] = [];
                try {
                  await page.goto(order.detailUrl, {
                    waitUntil: "domcontentloaded",
                    timeout: 15000,
                  });
                  if (isAmazonCheckpointUrl(page.url())) {
                    recordCheckpoint(
                      result,
                      `while loading detail fallback for order ${order.id}; stopped remaining orders`,
                    );
                    break;
                  }
                  await page
                    .waitForSelector(
                      '.a-box, [data-component="orderDetails"]',
                      {
                        timeout: 1000,
                      },
                    )
                    .catch(() => {});
                  items = await plugin.extractItems(page, enrichedHeader);
                  if (isAmazonCheckpointUrl(page.url())) {
                    recordCheckpoint(
                      result,
                      `while extracting detail fallback for order ${order.id}; stopped remaining orders`,
                    );
                    break;
                  }
                } catch (error) {
                  if (isAmazonCheckpointUrl(page.url())) {
                    recordCheckpoint(
                      result,
                      `while loading detail fallback for order ${order.id}; stopped remaining orders`,
                    );
                    break;
                  }
                  result.errors.push(
                    `Order ${order.id}: detail fallback failed: ${error}`,
                  );
                }
                if (result.humanVerificationRequired) {
                  break;
                }
                console.error(
                  `[fetch-orders] Found ${items.length} items from detail page`,
                );
                // A fallback must not discard invoice rows when a layout is
                // unsupported or the summary count is only an estimate.
                const selectedItems = selectFallbackItems(items, invoiceItems);
                result.items.push(...selectedItems);
                order.items = selectedItems;
                if (selectedItems.length < expectedItemCount) {
                  result.errors.push(
                    `Order ${order.id}: extracted ${selectedItems.length} product lines; summary reports ${expectedItemCount}. Retained available items; verify receipt completeness.`,
                  );
                }
              }
            }

            // Shipments need detail page (not on invoice)
            if (includeShipments) {
              console.error(
                `[fetch-orders] Fetching shipments from detail page`,
              );
              onProgress?.(
                `Order ${i + 1}/${result.orders.length} - Fetching shipments...`,
                i,
                result.orders.length,
              );
              await page.goto(order.detailUrl, {
                waitUntil: "domcontentloaded",
                timeout: 15000,
              });
              if (isAmazonCheckpointUrl(page.url())) {
                recordCheckpoint(
                  result,
                  `while loading shipments page for order ${order.id}; stopped remaining orders`,
                );
                break;
              }
              await page
                .waitForSelector(
                  '[data-component="shipments"], .shipment-is-delivered, .a-box',
                  { timeout: 1000 },
                )
                .catch(() => {});
              const shipmentOutcome = await extractShipmentsSafely(
                page,
                plugin,
                header,
                fetchTrackingNumbers,
              );
              if (shipmentOutcome.checkpoint) {
                recordCheckpoint(
                  result,
                  `while extracting shipments for order ${order.id}; stopped remaining orders`,
                );
                break;
              }
              const shipments = shipmentOutcome.shipments;
              result.shipments.push(...shipments);
              order.shipments = shipments;
            }

            // Transactions from detail page
            if (includeTransactions) {
              if (!includeShipments) {
                await page.goto(order.detailUrl, {
                  waitUntil: "domcontentloaded",
                  timeout: 15000,
                });
                if (isAmazonCheckpointUrl(page.url())) {
                  recordCheckpoint(
                    result,
                    `while loading transactions page for order ${order.id}; stopped remaining orders`,
                  );
                  break;
                }
              }
              if (isAmazonCheckpointUrl(page.url())) {
                recordCheckpoint(
                  result,
                  `before transactions extraction for order ${order.id}; stopped remaining orders`,
                );
                break;
              }
              const transactions = await plugin
                .extractTransactions(page, header)
                .catch(() => []);
              if (isAmazonCheckpointUrl(page.url())) {
                recordCheckpoint(
                  result,
                  `while extracting transactions for order ${order.id}; stopped remaining orders`,
                );
                break;
              }
              result.transactions.push(...transactions);
            }

            processedCount++;
          } else {
            // Detail page extraction (original method)
            console.error(`[fetch-orders] Navigating to: ${order.detailUrl}`);
            onProgress?.(
              `Order ${i + 1}/${result.orders.length} - Loading details...`,
              i,
              result.orders.length,
            );
            await page.goto(order.detailUrl, {
              waitUntil: "domcontentloaded",
              timeout: 30000,
            });
            if (isAmazonCheckpointUrl(page.url())) {
              recordCheckpoint(
                result,
                `while loading detail page for order ${order.id}; stopped remaining orders`,
              );
              break;
            }
            await page
              .waitForSelector(
                '#od-subtotals, [data-component="orderDetails"], .order-details, .a-box',
                { timeout: 1500 },
              )
              .catch(() => {});
            if (isAmazonCheckpointUrl(page.url())) {
              recordCheckpoint(
                result,
                `while loading detail page for order ${order.id}; stopped remaining orders`,
              );
              break;
            }
            console.error(`[fetch-orders] Page loaded for order ${order.id}`);

            // Run extractions in parallel for speed
            const extractionPromises: Promise<void>[] = [];
            let shipmentCheckpoint = false;

            // Order details extraction
            extractionPromises.push(
              extractOrderDetails(page, region)
                .then((details) => {
                  Object.assign(order, details);
                  console.error(`[fetch-orders] Order details extracted`);
                })
                .catch(() => {}),
            );

            // Items extraction
            if (includeItems) {
              extractionPromises.push(
                plugin
                  .extractItems(page, header)
                  .then((items) => {
                    console.error(`[fetch-orders] Found ${items.length} items`);
                    result.items.push(...items);
                    order.items = items;
                  })
                  .catch(() => {
                    order.items = [];
                  }),
              );
            }

            // Shipments extraction
            if (includeShipments) {
              extractionPromises.push(
                extractShipmentsSafely(
                  page,
                  plugin,
                  header,
                  fetchTrackingNumbers,
                ).then((outcome) => {
                  if (outcome.checkpoint) {
                    shipmentCheckpoint = true;
                    return;
                  }
                  result.shipments.push(...outcome.shipments);
                  order.shipments = outcome.shipments;
                }),
              );
            }

            // Transactions extraction
            if (includeTransactions) {
              extractionPromises.push(
                plugin
                  .extractTransactions(page, header)
                  .then((transactions) => {
                    result.transactions.push(...transactions);
                  })
                  .catch(() => {}),
              );
            }

            // Wait for all extractions to complete
            await Promise.all(extractionPromises);
            if (shipmentCheckpoint) {
              recordCheckpoint(
                result,
                `while extracting shipments for order ${order.id}; stopped remaining orders`,
              );
              break;
            }
            if (isAmazonCheckpointUrl(page.url())) {
              recordCheckpoint(
                result,
                `while extracting detail page for order ${order.id}; stopped remaining orders`,
              );
              break;
            }
            processedCount++;
          }
        } catch (error) {
          if (isAmazonCheckpointUrl(page.url())) {
            recordCheckpoint(
              result,
              `while processing order ${order.id}; stopped remaining orders`,
            );
            break;
          }
          result.errors.push(`Error extracting order ${order.id}: ${error}`);
          processedCount++;
        }
      }
    }

    if (result.humanVerificationRequired) {
      onProgress?.(
        "Stopped: Amazon requested human verification (checkpoint); retry after clearing it.",
        result.orders.length,
        result.orders.length,
      );
    } else if (result.interrupted) {
      onProgress?.(
        "Stopped early: fetch did not complete; review errors before relying on results.",
        result.orders.length,
        result.orders.length,
      );
    } else {
      onProgress?.(
        `Complete! ${result.orders.length} orders, ${result.items.length} items`,
        result.orders.length,
        result.orders.length,
      );
    }
    return result;
  } catch (error) {
    if (isAmazonCheckpointError(error) || isAmazonCheckpointUrl(page.url())) {
      result.errors.push(`Fetch error: ${error}`);
      recordCheckpoint(result, "during fetch; stopped");
      onProgress?.(
        "Stopped: Amazon requested human verification (checkpoint); retry after clearing it.",
        result.orders.length,
        result.orders.length,
      );
      return result;
    }
    result.errors.push(`Fetch error: ${error}`);
    result.interrupted = true;
    return result;
  }
}

// NOTE: fetchOrderDetails has been removed - use fetchOrders with orderId option instead.
// This ensures all order fetching uses the same proven logic.
