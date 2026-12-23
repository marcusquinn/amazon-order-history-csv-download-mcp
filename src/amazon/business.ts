/**
 * Amazon Business account detection, URL routing, and SPA transition helpers.
 *
 * Amazon Business accounts serve order history through a client-side hydrated
 * SPA at `/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/<year>/pagination/<page>/`
 * rather than the consumer `/your-orders/orders?timeFilter=year-<year>` endpoint.
 */

import type { Page } from "playwright";
import { getRegionByCode } from "./regions";

interface BrowserSelectOption {
  value: string;
  textContent: string | null;
}

interface BrowserSelectElement {
  value: string;
  options: ArrayLike<BrowserSelectOption>;
}

interface BrowserElementLike {
  textContent: string | null;
  getAttribute: (name: string) => string | null;
}

interface BrowserDocumentLike {
  body: { textContent: string | null } | null;
  querySelector: (selector: string) => BrowserSelectElement | null;
  querySelectorAll: (selector: string) => ArrayLike<BrowserElementLike>;
}

interface BrowserGlobalLike {
  document?: BrowserDocumentLike;
}

/**
 * DOM selectors that identify an Amazon Business experience.
 */
export const BUSINESS_ACCOUNT_SELECTORS: readonly string[] = [
  ".abnav-accountfor",
  '[aria-label="Amazon Business"]',
  "select#timeFilterDropdown",
  'select[name="selectedB2BGroupKey"]',
  'option[value^="yoAllOrders-"]',
];

const BUSINESS_ORDER_HISTORY_REF = "abn_yadd_ad_your_orders";
const DEFAULT_SPA_TRANSITION_TIMEOUT_MS = 8000;

/**
 * Return true when a URL points to an Amazon sign-in, MFA, or CVF challenge.
 */
export function isSignInUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes("/ap/signin") ||
    lower.includes("/ap/cvf") ||
    lower.includes("/ap/mfa") ||
    lower.includes("/ab/signin")
  );
}

/**
 * Return true when a URL carries Amazon Business host, path, query, or hash markers.
 */
export function isBusinessUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    const ref = parsed.searchParams.get("ref_")?.toLowerCase() ?? "";
    const hash = parsed.hash.toLowerCase();

    return (
      hostname.startsWith("business.") ||
      pathname.includes("/ab/order-history") ||
      pathname.includes("/b2b/") ||
      ref.startsWith("abn_") ||
      hash.startsWith("#time/")
    );
  } catch {
    return false;
  }
}

/**
 * Return true if the URL already targets the requested Amazon Business year/page hash.
 */
export function isBusinessTimePageUrl(
  url: string,
  year: number,
  pageNumber = 1,
): boolean {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    let normalizedHash = parsed.hash.toLowerCase();
    while (normalizedHash.endsWith("/")) {
      normalizedHash = normalizedHash.slice(0, -1);
    }
    return (
      pathname.includes("/gp/css/order-history") &&
      normalizedHash === `#time/${year}/pagination/${pageNumber}`
    );
  } catch {
    return false;
  }
}

/**
 * Validate that a candidate URL uses HTTPS on the expected Amazon regional host
 * (apex, `www.`, or `business.`).
 */
export function isAllowedAmazonUrl(
  candidateUrl: string,
  domain: string,
): boolean {
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname.toLowerCase();
    const normalizedDomain = domain.trim().toLowerCase();
    return (
      hostname === normalizedDomain ||
      hostname === `www.${normalizedDomain}` ||
      hostname === `business.${normalizedDomain}`
    );
  } catch {
    return false;
  }
}

/**
 * Resolve a relative or absolute href against a base URL and verify it stays on
 * an allowed Amazon regional host.
 */
export function resolveAmazonUrl(
  href: string,
  baseUrl: string,
  domain: string,
): string | undefined {
  const trimmed = href.trim();
  if (!trimmed) return undefined;

  const fallbackBase = `https://www.${domain}`;
  const effectiveBase = isAllowedAmazonUrl(baseUrl, domain)
    ? baseUrl
    : fallbackBase;

  try {
    const resolved = new URL(trimmed, effectiveBase).toString();
    return isAllowedAmazonUrl(resolved, domain) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the base Amazon Business order-history URL for a region.
 */
export function getBusinessBaseOrderHistoryUrl(region: string): string {
  const regionConfig = getRegionByCode(region);
  const domain = regionConfig?.domain || "amazon.com";
  return `https://www.${domain}/gp/css/order-history?ref_=${BUSINESS_ORDER_HISTORY_REF}`;
}

/**
 * Build the hash-routed Amazon Business order-history URL for a year and 1-based page.
 */
export function getBusinessOrderListUrl(
  region: string,
  year: number,
  pageNumber = 1,
): string {
  const safePage =
    Number.isFinite(pageNumber) && pageNumber >= 1
      ? Math.floor(pageNumber)
      : 1;
  return `${getBusinessBaseOrderHistoryUrl(region)}#time/${year}/pagination/${safePage}/`;
}

/**
 * Detect whether the current page belongs to an Amazon Business account.
 */
export async function detectBusinessAccount(page: Page): Promise<boolean> {
  try {
    if (isBusinessUrl(page.url())) {
      return true;
    }
  } catch {
    // Ignore URL read errors on closed/mock pages
  }

  if (typeof page.locator !== "function") {
    return false;
  }

  for (const selector of BUSINESS_ACCOUNT_SELECTORS) {
    try {
      const count = await page.locator(selector).count();
      if (count > 0) {
        return true;
      }
    } catch {
      // Ignore transient selector errors while probing DOM state
    }
  }

  return false;
}

/**
 * Fallback year selector for Amazon Business pages when `#time/<year>/...` hash
 * routing does not automatically switch `#timeFilterDropdown`.
 */
export async function selectBusinessYearFilter(
  page: Page,
  year: number,
): Promise<boolean> {
  if (typeof page.locator !== "function" || typeof page.evaluate !== "function") {
    return false;
  }

  try {
    const dropdown = page.locator("select#timeFilterDropdown").first();
    if ((await dropdown.count().catch(() => 0)) === 0) {
      return false;
    }

    const yearStr = String(year);
    const selection = await page.evaluate((targetYear: string) => {
      const browserGlobal = globalThis as unknown as BrowserGlobalLike;
      const select = browserGlobal.document?.querySelector(
        "select#timeFilterDropdown",
      );
      if (!select) return { targetValue: null, alreadySelected: false };

      const options = Array.from(select.options);
      const exactCandidates = new Set([
        targetYear,
        `year-${targetYear}`,
        `yoAllOrders-${targetYear}`,
      ]);
      const match = options.find((option) => {
        const value = option.value.trim();
        const label = (option.textContent || "").trim();
        return exactCandidates.has(value) || label === targetYear;
      });

      if (!match) return { targetValue: null, alreadySelected: false };

      return {
        targetValue: match.value,
        alreadySelected: select.value === match.value,
      };
    }, yearStr);

    if (!selection.targetValue || selection.alreadySelected) {
      return false;
    }

    await dropdown.selectOption(selection.targetValue);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether an `.a-pagination` bar is rendered on the current page.
 */
export async function hasPaginationContainer(page: Page): Promise<boolean> {
  if (typeof page.locator !== "function") {
    return false;
  }

  try {
    return (await page.locator(".a-pagination").count()) > 0;
  } catch {
    return false;
  }
}

/**
 * Wait until the order IDs rendered on an SPA page differ from `previousOrderIds`,
 * or an explicit empty-orders state renders.
 */
export async function waitForOrderCardsChange(
  page: Page,
  previousOrderIds: string[],
  timeoutMs = DEFAULT_SPA_TRANSITION_TIMEOUT_MS,
): Promise<boolean> {
  if (typeof page.waitForFunction !== "function") {
    return false;
  }

  const previousSignature = previousOrderIds.join(",");

  try {
    await page.waitForFunction(
      (prevSig: string) => {
        const browserGlobal = globalThis as unknown as BrowserGlobalLike;
        const doc = browserGlobal.document;
        if (!doc) return false;

        const idSet = new Set<string>();
        const idNodes = Array.from(
          doc.querySelectorAll(
            '.yohtmlc-order-id, [data-component="orderCard"], .order-card, .js-order-card, .a-box-group.order, #ordersContainer .order, #yourOrderInfoSection .order, a[href*="orderID="]',
          ),
        );

        const orderIdHrefRe = /orderID=([0-9-]+)/;
        const standardOrderIdRe = /\b(\d{3}-\d{7}-\d{7})\b/;
        const freshOrderIdRe =
          /\b([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/i;

        for (const node of idNodes) {
          const href = node.getAttribute("href") || "";
          const hrefMatch = orderIdHrefRe.exec(href);
          if (hrefMatch) {
            idSet.add(hrefMatch[1]);
          }
          const text = node.textContent || "";
          const stdMatch = standardOrderIdRe.exec(text);
          if (stdMatch) {
            idSet.add(stdMatch[1]);
          }
          const freshMatch = freshOrderIdRe.exec(text);
          if (freshMatch) {
            idSet.add(freshMatch[1]);
          }
        }

        const currentIds = Array.from(idSet);
        if (currentIds.length > 0) {
          return currentIds.join(",") !== prevSig;
        }

        const bodyText = (doc.body?.textContent || "").toLowerCase();
        return (
          bodyText.includes("0 orders") ||
          bodyText.includes("haven't placed any orders") ||
          bodyText.includes("not placed any orders") ||
          bodyText.includes("no orders found") ||
          bodyText.includes("no orders placed") ||
          bodyText.includes("no matching orders")
        );
      },
      previousSignature,
      { timeout: timeoutMs },
    );
    return true;
  } catch {
    return false;
  }
}
