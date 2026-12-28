/**
 * Transactions page extraction for Amazon.
 * Extracts from: https://www.amazon.{domain}/cpe/yourpayments/transactions
 *
 * This page contains ALL payment transactions across all orders,
 * making it much faster than extracting from individual order pages.
 *
 * Based on AZAD's transaction.ts, transaction0.ts, and transaction1.ts patterns.
 */

import { Page } from "playwright";
import { Transaction } from "../../core/types/transaction";
import { parseMoney, getCurrencySymbol } from "../../core/types/money";
import { parseDate } from "../../core/utils/date";
import { assertNotCheckpoint } from "../checkpoint";
import { getRegionByCode } from "../regions";

interface BrowserElement {
  textContent: string | null;
  classList: { contains: (className: string) => boolean };
  querySelector: (selector: string) => BrowserElement | null;
  querySelectorAll: (selector: string) => ArrayLike<BrowserElement>;
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => BrowserElement | null;
  parentElement?: BrowserElement | null;
}

interface BrowserDocument {
  querySelectorAll: (selector: string) => ArrayLike<BrowserElement>;
}

interface BrowserWindow {
  document: BrowserDocument;
}

interface RawApxTransaction {
  dateText: string;
  amountText: string;
  cardInfo: string;
  orderIds: string[];
  vendor: string;
  status: string;
  rowAnchor?: string;
}

const APX_TRANSACTION_SELECTOR =
  ".apx-transactions-line-item-component-container";
const APX_PAGE_TRANSITION_TIMEOUT_MS = 10000;
type ScrollAdvanceMode = "pagination" | "scroll";
type MergeMode = "initial" | ScrollAdvanceMode;

// Stable virtualized-row anchors are kept out of serialized Transaction fields.
const transactionRowAnchors = new WeakMap<Transaction, string>();

/**
 * Parse an amount from the transactions page, trusting the region's currency.
 * The page always displays amounts in the region's currency, but bare "$"
 * symbols would otherwise be interpreted as USD (e.g. on amazon.com.au).
 */
function parseRegionMoney(formatted: string, currency: string) {
  const money = parseMoney(formatted, currency);
  money.currency = currency;
  money.currencySymbol = getCurrencySymbol(currency);
  return money;
}

/**
 * Get transactions page URL for a region.
 */
export function getTransactionsPageUrl(region: string): string {
  const regionConfig = getRegionByCode(region);
  const domain = regionConfig?.domain || "amazon.com";
  return `https://www.${domain}/cpe/yourpayments/transactions`;
}

/**
 * Extract all transactions from the transactions page.
 * Uses page navigation for APX layouts and scrolling for legacy layouts.
 */
export async function extractTransactionsFromPage(
  page: Page,
  region: string,
  options?: {
    startDate?: Date;
    endDate?: Date;
    maxScrolls?: number;
    onProgress?: (message: string, count: number) => void;
  },
): Promise<Transaction[]> {
  const regionConfig = getRegionByCode(region);
  const currency = regionConfig?.currency || "USD";
  const url = getTransactionsPageUrl(region);

  const { startDate, endDate, maxScrolls = 50, onProgress } = options || {};

  // Navigate to transactions page
  onProgress?.("Loading transactions page...", 0);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  assertNotCheckpoint(page, "while loading the transactions page");

  // Wait for transactions to load (current "apx" structure or legacy selectors)
  await page
    .waitForSelector(
      '.apx-transactions-line-item-component-container, [data-testid="transaction-link"], .transaction-date-container, .transactions-line-item',
      { timeout: 10000 },
    )
    .catch(() => {});
  assertNotCheckpoint(page, "while loading the transactions page");

  // Give initial content time to render
  await page.waitForTimeout(1000);
  assertNotCheckpoint(page, "while loading the transactions page");

  let allTransactions: Transaction[] = [];
  let pageCount = 0;
  let previousCount = 0;
  let stableCount = 0;
  let nextMergeMode: MergeMode = "initial";

  // The transactions page is paginated (Previous/Next page buttons).
  // Walk pages until there's no enabled Next button, we pass the start date,
  // or we hit the page limit (reuses maxScrolls as a page cap).
  while (pageCount < maxScrolls) {
    assertNotCheckpoint(page, "before extracting transactions");

    // Extract current transactions
    let pageTransactions: Transaction[];
    try {
      pageTransactions = await extractVisibleTransactions(page, currency);
    } catch (error) {
      assertNotCheckpoint(page, "after extracting transactions");
      throw error;
    }
    assertNotCheckpoint(page, "after extracting transactions");

    // Merge with existing (overlap-aware)
    allTransactions = mergeTransactions(
      allTransactions,
      pageTransactions,
      nextMergeMode,
    );

    onProgress?.(
      `Found ${allTransactions.length} transactions...`,
      allTransactions.length,
    );

    if (pageTransactions.length === 0) {
      // Nothing extracted on this page - no point paginating further
      break;
    }

    // Stop if nothing new turned up for several rounds (guards the legacy
    // infinite-scroll path, which has no reliable "last page" signal)
    if (allTransactions.length === previousCount) {
      stableCount++;
      if (stableCount >= 3) {
        break;
      }
    } else {
      stableCount = 0;
    }
    previousCount = allTransactions.length;

    // Check date range - stop if we've gone past the start date
    // (transactions are listed newest-first)
    if (startDate && allTransactions.length > 0) {
      const oldestDate = Math.min(
        ...allTransactions.map((t) => t.date.getTime()),
      );
      if (oldestDate < startDate.getTime()) {
        break;
      }
    }

    // Move to the next page if there is one
    const advanced = await goToNextPage(page);
    assertNotCheckpoint(page, "during transactions pagination");
    if (!advanced) {
      break;
    }
    nextMergeMode = advanced;
    pageCount++;
  }

  // Drop rows scraped off Amazon error banners ("There was a problem")
  // rather than real transaction line items
  allTransactions = allTransactions.filter(
    (t) => !/there was a problem/i.test(t.vendor),
  );

  // Filter by date range if specified
  let filteredTransactions = allTransactions;
  if (startDate || endDate) {
    filteredTransactions = allTransactions.filter((t) => {
      if (startDate && t.date < startDate) return false;
      if (endDate && t.date > endDate) return false;
      return true;
    });
  }

  // Sort by date descending (newest first)
  filteredTransactions.sort((a, b) => b.date.getTime() - a.date.getTime());

  onProgress?.(
    `Complete: ${filteredTransactions.length} transactions`,
    filteredTransactions.length,
  );

  return filteredTransactions;
}

/**
 * Extract visible transactions from current page state.
 * Implements multiple strategies based on AZAD's approach.
 */
async function extractVisibleTransactions(
  page: Page,
  currency: string,
): Promise<Transaction[]> {
  // Try the current Amazon structure first (apx-prefixed classes, 2025+)
  let transactions = await extractStrategyApx(page, currency);
  if (transactions.length > 0) {
    return transactions;
  }

  // Try Strategy 0 (legacy transaction-date-container based)
  transactions = await extractStrategy0(page, currency);
  if (transactions.length > 0) {
    return transactions;
  }

  // Try Strategy 1 (component-based parsing)
  transactions = await extractStrategy1(page, currency);
  if (transactions.length > 0) {
    return transactions;
  }

  // Fallback: generic extraction
  return extractGeneric(page, currency);
}

/**
 * Current strategy: extract from the apx-* component structure (2025+).
 *
 * Page layout:
 *   .apx-transaction-date-container            <- "28 June 2026"
 *   .a-section                                 <- sibling holding that date's items
 *     .apx-transactions-line-item-component-container   <- one per transaction
 *       row: payment method ("Visa ****1234") + amount ("-$47.99")
 *       row (optional): status ("Pending")
 *       row: order link  <a href="...orderID=xxx">Order #xxx</a>
 *       row (optional): vendor ("Amazon AU", "Audible Limited (AU)", ...)
 *
 * Walks date containers and line items in document order in a single
 * page.evaluate, tracking the current date as it goes.
 */
async function extractStrategyApx(
  page: Page,
  currency: string,
): Promise<Transaction[]> {
  const rawTransactions: RawApxTransaction[] = await page.evaluate(() => {
    const STATUS_RE = /^(Pending|Completed|In progress|Charged|Refunded)$/i;
    const getOrderIds = (item: BrowserElement): string[] => {
      const orderIds = item.querySelectorAll('a[href*="orderID="]');
      const matchedOrderIds = Array.from(orderIds)
        .map((anchor) => anchor.getAttribute("href") || "")
        .map((href) => href.match(/orderID=([A-Z0-9-]+)/i)?.[1])
        .filter((orderId): orderId is string => Boolean(orderId));

      if (matchedOrderIds.length > 0) return matchedOrderIds;

      return item.textContent?.match(/[A-Z]?\d{2,3}-\d{7}-\d{7}/g) || [];
    };

    const getTransactionFields = (
      item: BrowserElement,
    ): Omit<RawApxTransaction, "dateText" | "orderIds"> => {
      let amountText = "";
      let cardInfo = "";
      let vendor = "";
      let status = "";

      for (const span of Array.from(item.querySelectorAll("span"))) {
        const text = span.textContent?.trim() || "";
        if (!text) continue;

        const isBold = span.classList.contains("a-text-bold");
        const isAmount = isBold && Boolean(span.closest(".a-text-right"));

        if (isAmount && !amountText) {
          amountText = text;
        } else if (isBold && !cardInfo) {
          cardInfo = text;
        } else if (STATUS_RE.test(text) && !status) {
          status = text;
        } else if (!isBold && !text.startsWith("Order #") && !vendor) {
          vendor = text;
        }
      }

      return { amountText, cardInfo, vendor, status };
    };

    const browserWindow = globalThis as unknown as BrowserWindow;
    const getRowAnchor = (el: BrowserElement): string | undefined => {
      let node: BrowserElement | null | undefined = el;
      for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
        for (const attr of [
          "data-row-index",
          "data-index",
          "aria-rowindex",
          "aria-posinset",
        ]) {
          const raw = node.getAttribute(attr);
          if (raw && /^\d+$/.test(raw.trim())) return `idx:${raw.trim()}`;
        }
        const style = node.getAttribute("style") || "";
        const translateY = /translateY\(\s*(-?[\d.]+)px/i.exec(style);
        if (translateY) return `y:${Math.round(Number(translateY[1]))}`;
        const translate3d = /translate3d\(\s*-?[\d.]+px\s*,\s*(-?[\d.]+)px/i.exec(
          style,
        );
        if (translate3d) return `y:${Math.round(Number(translate3d[1]))}`;
        const top = /(?:^|;)\s*top\s*:\s*(-?[\d.]+)px/i.exec(style);
        if (top) return `y:${Math.round(Number(top[1]))}`;
      }
      return undefined;
    };
    const nodes = Array.from(
      browserWindow.document.querySelectorAll(
        ".apx-transaction-date-container, .apx-transactions-line-item-component-container",
      ),
    );
    const results: RawApxTransaction[] = [];
    let currentDate = "";

    for (const node of nodes) {
      if (node.classList.contains("apx-transaction-date-container")) {
        currentDate = node.textContent?.trim() || "";
        continue;
      }

      results.push({
        dateText: currentDate,
        orderIds: getOrderIds(node),
        rowAnchor: getRowAnchor(node),
        ...getTransactionFields(node),
      });
    }

    return results;
  });

  const transactions: Transaction[] = [];
  for (const raw of rawTransactions) {
    const date = parseDate(raw.dateText);
    if (!date) {
      console.error(
        `[transactions-page] apx: could not parse date "${raw.dateText}"`,
      );
      continue;
    }

    const transaction: Transaction = {
      date,
      orderIds: [...new Set(raw.orderIds)],
      amount: parseRegionMoney(raw.amountText || "0", currency),
      cardInfo: raw.cardInfo,
      vendor: raw.vendor,
      platformData: {
        source: "transactions-page",
        status: raw.status || undefined,
        isRefund: raw.amountText.trim().startsWith("+"),
      },
    };
    if (raw.rowAnchor) transactionRowAnchors.set(transaction, raw.rowAnchor);
    transactions.push(transaction);
  }

  console.error(
    `[transactions-page] apx strategy: extracted ${transactions.length} transactions`,
  );
  return transactions;
}

/**
 * Strategy 0: Extract from transaction-date-container structure.
 * Based on AZAD's transaction0.ts
 */
async function extractStrategy0(
  page: Page,
  currency: string,
): Promise<Transaction[]> {
  const transactions: Transaction[] = [];

  // Find all date containers
  const dateContainers = await page
    .locator(".transaction-date-container")
    .all();

  for (const dateContainer of dateContainers) {
    try {
      const dateText = await dateContainer
        .textContent({ timeout: 300 })
        .catch(() => "");
      if (!dateText) continue;

      const date = parseDate(dateText.trim());
      if (!date) continue;

      // Get the sibling container with transaction items
      const siblingContainer = dateContainer.locator(
        "xpath=following-sibling::*[1]",
      );
      const transactionItems = await siblingContainer
        .locator(".transactions-line-item")
        .all();

      for (const item of transactionItems) {
        const transaction = await extractTransactionItem(item, date, currency);
        if (transaction) {
          transactions.push(transaction);
        }
      }
    } catch {
      continue;
    }
  }

  return transactions;
}

/**
 * Strategy 1: Extract using data-testid attributes and modern selectors.
 * Updated for 2024+ Amazon transactions page structure.
 *
 * Performs the whole DOM read in a single page.evaluate() so growing
 * infinite-scroll pages stay fast instead of issuing dozens of CDP
 * round-trips per transaction link.
 */
async function extractStrategy1(
  page: Page,
  currency: string,
): Promise<Transaction[]> {
  interface RawStrategy1Transaction {
    dateText: string;
    vendor: string;
    cardName: string;
    cardNumber: string;
    orderIds: string[];
    fullText: string;
    rowAnchor?: string;
  }

  const rawTransactions: RawStrategy1Transaction[] = await page.evaluate(() => {
    const browserWindow = globalThis as unknown as BrowserWindow;
    const getRowAnchor = (el: BrowserElement): string | undefined => {
      let node: BrowserElement | null | undefined = el;
      for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
        for (const attr of [
          "data-row-index",
          "data-index",
          "aria-rowindex",
          "aria-posinset",
        ]) {
          const raw = node.getAttribute(attr);
          if (raw && /^\d+$/.test(raw.trim())) return `idx:${raw.trim()}`;
        }
        const style = node.getAttribute("style") || "";
        const translateY = /translateY\(\s*(-?[\d.]+)px/i.exec(style);
        if (translateY) return `y:${Math.round(Number(translateY[1]))}`;
        const translate3d = /translate3d\(\s*-?[\d.]+px\s*,\s*(-?[\d.]+)px/i.exec(
          style,
        );
        if (translate3d) return `y:${Math.round(Number(translate3d[1]))}`;
        const top = /(?:^|;)\s*top\s*:\s*(-?[\d.]+)px/i.exec(style);
        if (top) return `y:${Math.round(Number(top[1]))}`;
      }
      return undefined;
    };
    const links = Array.from(
      browserWindow.document.querySelectorAll(
        '[data-testid="transaction-link"]',
      ),
    );
    return links.map((link) => {
      const dateSpans = Array.from(
        link.querySelectorAll('span[data-testid="text"]'),
      ).map((span) => (span.textContent || "").trim());
      const cardName =
        (link
          .querySelector('[data-testid="method-details-name"]')
          ?.textContent?.trim() || "");
      const cardNumber =
        (link
          .querySelector('[data-testid="method-details-number"]')
          ?.textContent?.trim() || "");
      const textBlocks = Array.from(
        link.querySelectorAll('div[data-testid="text"]'),
      ).map((div) => (div.textContent || "").trim());
      const fullText = (link.textContent || "").trim();

      const orderIdSet = new Set<string>();
      for (const text of [...textBlocks, fullText]) {
        const matches = text.match(/[A-Z]?\d{2,3}-\d{7}-\d{7}/g);
        if (matches) {
          for (const match of matches) orderIdSet.add(match);
        }
      }

      return {
        dateText: dateSpans[0] || "",
        vendor: dateSpans[2] || "",
        cardName,
        cardNumber,
        orderIds: Array.from(orderIdSet),
        fullText,
        rowAnchor: getRowAnchor(link),
      };
    });
  });

  console.error(
    `[transactions-page] Strategy 1: Found ${rawTransactions.length} transaction links`,
  );

  const transactions: Transaction[] = [];
  for (const raw of rawTransactions) {
    try {
      const date = parseDate(raw.dateText);
      if (!date) {
        console.error(
          `[transactions-page] Could not parse date: "${raw.dateText}"`,
        );
        continue;
      }

      const cardInfo =
        raw.cardName && raw.cardNumber
          ? `${raw.cardName} ••••${raw.cardNumber}`
          : raw.cardName;

      // Match amounts like "-£47.64", "+£93.59", "£1,399.13"
      const amountMatch = raw.fullText.match(
        /([+-])?\s*([£$€])\s*([\d,]+\.?\d*)/,
      );
      let amount = parseRegionMoney("0", currency);
      if (amountMatch) {
        const sign = amountMatch[1] === "+" ? "" : "-";
        const amountStr = `${sign}${amountMatch[2]}${amountMatch[3]}`;
        amount = parseRegionMoney(amountStr, currency);
      }

      // Determine if refund based on amount sign or status text
      const isRefund = Boolean(
        raw.fullText.includes("Refunded") ||
          (amountMatch && amountMatch[1] === "+"),
      );

      // Extract status
      const statusMatch = raw.fullText.match(
        /\b(Pending|Charged|Refunded|Completed)\b/i,
      );
      const status = statusMatch ? statusMatch[1] : undefined;

      transactions.push({
        date,
        orderIds: raw.orderIds,
        amount,
        cardInfo,
        vendor: raw.vendor.trim(),
        platformData: {
          source: "transactions-page",
          status,
          isRefund,
        },
      });
      const added = transactions[transactions.length - 1];
      if (raw.rowAnchor) {
        transactionRowAnchors.set(added, raw.rowAnchor);
      }
    } catch (e) {
      console.error(`[transactions-page] Error extracting transaction: ${e}`);
      continue;
    }
  }

  console.error(
    `[transactions-page] Strategy 1: Extracted ${transactions.length} transactions`,
  );
  return transactions;
}

/**
 * Generic extraction fallback.
 */
async function extractGeneric(
  page: Page,
  currency: string,
): Promise<Transaction[]> {
  const transactions: Transaction[] = [];

  // Get all text content and try to parse transactions
  const rows = await page.locator('.a-row, [class*="transaction"]').all();

  for (const row of rows) {
    try {
      const text = await row.textContent({ timeout: 200 }).catch(() => "");
      if (!text) continue;

      // Must have an order ID pattern to be a transaction
      if (!text.match(/\d{3}-\d{7}-\d{7}/)) continue;

      const transaction = parseTransactionText(text, currency);
      if (transaction) {
        transactions.push(transaction);
      }
    } catch {
      continue;
    }
  }

  return transactions;
}

/**
 * Extract a single transaction item.
 */
async function extractTransactionItem(
  item: ReturnType<Page["locator"]>,
  date: Date,
  currency: string,
): Promise<Transaction | null> {
  try {
    const itemText = await item.textContent({ timeout: 300 }).catch(() => "");
    if (!itemText) return null;

    // Extract order IDs
    const orderIdMatches = itemText.match(/\d{3}-\d{7}-\d{7}/g) || [];
    const orderIds = [...new Set(orderIdMatches)];

    if (orderIds.length === 0) return null;

    // Extract amount
    const amountMatch =
      itemText.match(/([$£€¥]|USD|GBP|EUR|CAD|AUD)\s*([\d,]+\.?\d*)/i) ||
      itemText.match(/([\d,]+\.?\d*)\s*([$£€¥]|USD|GBP|EUR|CAD|AUD)/i);
    const amount = amountMatch
      ? parseRegionMoney(amountMatch[0], currency)
      : parseRegionMoney("0", currency);

    // Extract card info (e.g., "Visa ****1234" or "ending in 1234")
    const cardMatch =
      itemText.match(
        /(Visa|Mastercard|Amex|American Express|Discover|Debit)[^*]*(\*{3,4}\d{4}|\d{4})/i,
      ) ||
      itemText.match(/ending\s*in\s*(\d{4})/i) ||
      itemText.match(/(\*{3,4}\d{4})/);
    const cardInfo = cardMatch ? cardMatch[0].trim() : "";

    // Extract vendor (text that's not order ID, amount, or card)
    let vendor = itemText
      .replace(/\d{3}-\d{7}-\d{7}/g, "")
      .replace(/([$£€¥]|USD|GBP|EUR|CAD|AUD)\s*[\d,]+\.?\d*/gi, "")
      .replace(
        /(Visa|Mastercard|Amex|American Express|Discover|Debit)[^*]*\*{3,4}\d{4}/gi,
        "",
      )
      .replace(/ending\s*in\s*\d{4}/gi, "")
      .replace(/\*{3,4}\d{4}/g, "")
      .replace(/Pending|Charged|Completed|Refunded/gi, "")
      .trim();

    // Clean up vendor - take first meaningful segment
    vendor = vendor.split(/\s{2,}|\n/)[0]?.trim() || "";

    return {
      date,
      orderIds,
      amount,
      cardInfo,
      vendor,
      platformData: { source: "transactions-page" },
    };
  } catch {
    return null;
  }
}

/**
 * Parse transaction from text content.
 */
function parseTransactionText(
  text: string,
  currency: string,
): Transaction | null {
  // Extract date
  const datePatterns = [
    /([\p{L}.]+\s+\d{1,2},?\s+\d{4})/u, // "January 15, 2024"
    /(\d{1,2}\.?\s+[\p{L}.]+\s+\d{4})/u, // "15 January 2024" / "15. März 2024"
    /(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/, // "01/15/2024"
  ];

  let date: Date | null = null;
  for (const pattern of datePatterns) {
    const match = text.match(pattern);
    if (match) {
      date = parseDate(match[1]);
      if (date) break;
    }
  }

  if (!date) return null;

  // Extract order IDs
  const orderIdMatches = text.match(/\d{3}-\d{7}-\d{7}/g) || [];
  const orderIds = [...new Set(orderIdMatches)];

  if (orderIds.length === 0) return null;

  // Extract amount
  const amountMatch =
    text.match(/([$£€¥])\s*([\d,]+\.?\d*)/) ||
    text.match(/([\d,]+\.?\d*)\s*([$£€¥])/);
  const amount = amountMatch
    ? parseRegionMoney(amountMatch[0], currency)
    : parseRegionMoney("0", currency);

  // Extract card info
  const cardMatch =
    text.match(/(Visa|Mastercard|Amex|Discover)[^*]*(\*{3,4}\d{4})/i) ||
    text.match(/(\*{3,4}\d{4})/);
  const cardInfo = cardMatch ? cardMatch[0].trim() : "";

  // Extract vendor
  let vendor = text
    .replace(/\d{3}-\d{7}-\d{7}/g, "")
    .replace(/([$£€¥])\s*[\d,]+\.?\d*/g, "")
    .replace(/([\d,]+\.?\d*)\s*([$£€¥])/g, "")
    .replace(/(Visa|Mastercard|Amex|Discover)[^*]*\*{3,4}\d{4}/gi, "")
    .replace(/\*{3,4}\d{4}/g, "")
    .replace(/\w+\s+\d{1,2},?\s+\d{4}/g, "")
    .replace(/\d{1,2}\s+\w+\s+\d{4}/g, "")
    .replace(/Pending|Charged|Completed|Refunded/gi, "")
    .trim();

  vendor = vendor.split(/\s{2,}|\n/)[0]?.trim() || "";

  return {
    date,
    orderIds,
    amount,
    cardInfo,
    vendor,
    platformData: { source: "transactions-page" },
  };
}

/**
 * Advance to the next page of transactions.
 * Returns true if navigation happened, false if there is no next page.
 *
 * The paginated page uses a form-submit button:
 *   <input name="ppw-widgetEvent:DefaultNextPageNavigationEvent:..." type="submit">
 * (disabled buttons have no such input / carry the disabled attribute).
 * Falls back to scrolling for legacy infinite-scroll layouts.
 */
async function goToNextPage(
  page: Page,
): Promise<ScrollAdvanceMode | false> {
  const nextButton = page.locator(
    'input[name*="DefaultNextPageNavigationEvent"]:not([disabled])',
  );

  const count = await nextButton.count().catch(() => 0);
  if (count > 0) {
    const previousRows = (
      await page.locator(APX_TRANSACTION_SELECTOR).allTextContents()
    ).map((row) => row.trim());

    try {
      await nextButton.first().click({ noWaitAfter: true });
      await page.waitForFunction(
        (previous: { rows: string[]; selector: string }) => {
          const browserWindow = globalThis as unknown as BrowserWindow;
          const currentRows = Array.from(
            browserWindow.document.querySelectorAll(previous.selector),
          ).map((row) => row.textContent?.trim() || "");
          return (
            currentRows.length > 0 &&
            currentRows.join("\n") !== previous.rows.join("\n")
          );
        },
        { rows: previousRows, selector: APX_TRANSACTION_SELECTOR },
        { timeout: APX_PAGE_TRANSITION_TIMEOUT_MS },
      );
      return "pagination";
    } catch {
      return false;
    }
  }

  // Legacy infinite-scroll layout. Amazon virtualizes the row list, so row
  // counts can go down as older batches render (for example 131 -> 121) even
  // though the oldest visible row advanced. Track the last row's identity
  // instead of only the row count.
  const transactionRows = page.locator(
    '[data-testid="transaction-link"], .transactions-line-item',
  );
  const beforeCount = await transactionRows.count().catch(() => 0);
  if (beforeCount > 0) {
    const lastSignature = async (): Promise<string> => {
      if ((await transactionRows.count().catch(() => 0)) === 0) return "";
      const signature = await transactionRows
        .last()
        .evaluate(
          (el): string => {
            const node = el as unknown as {
              textContent?: string | null;
              outerHTML?: string;
            };
            const browserGlobal = globalThis as unknown as {
              scrollY?: number;
              document?: {
                scrollingElement?: { scrollTop?: number } | null;
              };
            };
            return [
              (node.textContent || "").replace(/\s+/g, " ").trim(),
              node.outerHTML || "",
              browserGlobal.scrollY ?? 0,
              browserGlobal.document?.scrollingElement?.scrollTop ?? 0,
            ].join("|");
          },
          undefined,
          { timeout: 500 },
        )
        .catch(() => "");
      if (signature) return signature;
      const text = await transactionRows
        .last()
        .textContent({ timeout: 500 })
        .catch(() => "");
      return (text || "").replace(/\s+/g, " ").trim();
    };
    const beforeLast = await lastSignature();

    for (let attempt = 0; attempt < 3; attempt++) {
      const last = transactionRows.last();
      await last.scrollIntoViewIfNeeded().catch(() => {});
      await last
        .evaluate((el) => {
          const target = el as unknown as {
            scrollIntoView?: (options?: { block?: string }) => void;
          };
          target.scrollIntoView?.({ block: "end" });
        })
        .catch(() => {});
      await page.mouse.wheel(0, 3000).catch(() => {});

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(200);
        const afterCount = await transactionRows.count().catch(() => 0);
        const afterLast = await lastSignature();
        if (
          afterCount !== beforeCount ||
          (afterLast && afterLast !== beforeLast)
        ) {
          return "scroll";
        }
      }
    }
  }

  return false;
}

/**
 * Merge transactions, removing overlapping virtualized windows while preserving
 * genuinely identical transactions that appear together in the same window.
 *
 * Stable DOM row anchors (virtual index / translate position) make overlaps
 * unambiguous even when consecutive rows have identical field values. When no
 * anchors are available, fall back to the longest suffix/prefix identity match.
 */
function mergeMatchedTransaction(
  existingTx: Transaction,
  incomingTx: Transaction,
  anchor?: string,
): Transaction {
  const existingPlatformData = existingTx.platformData ?? {};
  const incomingPlatformData = incomingTx.platformData ?? {};
  const platformData: Record<string, unknown> = {
    ...existingPlatformData,
    ...incomingPlatformData,
  };
  if (
    incomingPlatformData.status === undefined &&
    existingPlatformData.status !== undefined
  ) {
    platformData.status = existingPlatformData.status;
  }
  const merged: Transaction = {
    ...existingTx,
    platformData,
  };
  if (anchor) transactionRowAnchors.set(merged, anchor);
  return merged;
}

function mergeTransactions(
  existing: Transaction[],
  newTransactions: Transaction[],
  mode: MergeMode = "scroll",
): Transaction[] {
  if (newTransactions.length === 0) return existing;
  if (existing.length === 0) return [...newTransactions];
  if (mode === "pagination") return [...existing, ...newTransactions];

  const existingAnchors = existing.map((t) => transactionRowAnchors.get(t));
  const incomingAnchors = newTransactions.map((t) =>
    transactionRowAnchors.get(t),
  );
  if (
    existingAnchors.every((anchor): anchor is string => Boolean(anchor)) &&
    incomingAnchors.every((anchor): anchor is string => Boolean(anchor))
  ) {
    const merged = existing.slice();
    const existingIndexByAnchor = new Map<string, number>();
    existingAnchors.forEach((anchor, index) => {
      if (!existingIndexByAnchor.has(anchor)) {
        existingIndexByAnchor.set(anchor, index);
      }
    });
    for (let i = 0; i < newTransactions.length; i++) {
      const anchor = incomingAnchors[i];
      const matchIndex = existingIndexByAnchor.get(anchor);
      if (matchIndex !== undefined) {
        merged[matchIndex] = mergeMatchedTransaction(
          merged[matchIndex],
          newTransactions[i],
          anchor,
        );
        continue;
      }
      existingIndexByAnchor.set(anchor, merged.length);
      merged.push(newTransactions[i]);
    }
    return merged;
  }

  const identityKey = (t: Transaction): string =>
    [
      t.date.toISOString(),
      [...t.orderIds].sort().join(","),
      t.amount.amount,
      t.amount.currency,
      t.vendor,
      t.cardInfo,
      t.platformData?.isRefund ? "1" : "0",
    ].join("|");

  const maxOverlap = Math.min(existing.length, newTransactions.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      if (
        identityKey(existing[existing.length - overlap + i]) !==
        identityKey(newTransactions[i])
      ) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const merged = existing.slice();
      for (let i = 0; i < overlap; i++) {
        const existingIndex = existing.length - overlap + i;
        const anchor = existingAnchors[existingIndex];
        merged[existingIndex] = mergeMatchedTransaction(
          merged[existingIndex],
          newTransactions[i],
          anchor,
        );
      }
      return [...merged, ...newTransactions.slice(overlap)];
    }
  }
  return [...existing, ...newTransactions];
}
