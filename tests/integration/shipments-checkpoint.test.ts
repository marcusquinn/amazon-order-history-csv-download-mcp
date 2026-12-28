/**
 * Integration tests for shipment tracking checkpoint handling.
 */

import { Browser, Page, chromium } from "playwright";
import { AmazonCheckpointError } from "../../src/amazon/checkpoint";
import { extractShipments } from "../../src/amazon/extractors/shipments";
import type { OrderHeader } from "../../src/core/types/order";

const ORDER_ID = "111-1111111-1111111";
const DETAIL_URL = `https://www.amazon.com/gp/your-account/order-details?orderID=${ORDER_ID}`;

const HEADER: OrderHeader = {
  id: ORDER_ID,
  orderId: ORDER_ID,
  date: null,
  total: {
    amount: 0,
    currency: "USD",
    currencySymbol: "$",
    formatted: "$0.00",
  },
  detailUrl: DETAIL_URL,
  platform: "amazon",
  region: "us",
};

const DETAIL_HTML = `
  <main>
    <div class="tracking-package">
      <span>Shipped</span>
      <a href="https://www.amazon.com/progress-tracker/package?trackingId=FIRST">Track package</a>
    </div>
    <div class="tracking-package">
      <span>Shipped</span>
      <a href="https://www.amazon.com/progress-tracker/package?trackingId=SECOND">Track package</a>
    </div>
  </main>
`;

describe("shipment tracking checkpoint handling", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      console.log(
        "Playwright browser not available, skipping integration tests",
      );
    }
  });

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    if (browser) page = await browser.newPage();
  });

  afterEach(async () => {
    await page?.close();
  });

  it("stops on a checkpoint reached from a tracking link and does not restore the detail page", async () => {
    if (!browser) return;

    const trackingRequests: string[] = [];
    await page.route("**/order-details**", async (route) => {
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: DETAIL_HTML,
      });
    });
    await page.route("**/progress-tracker/**", async (route) => {
      trackingRequests.push(route.request().url());
      await route.fulfill({
        status: 302,
        headers: {
          location:
            "https://www.amazon.com/checkpoint/continue?token=tracking",
        },
      });
    });
    await page.route("**/checkpoint/**", async (route) => {
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<html><body><h1>Verify your identity</h1></body></html>",
      });
    });

    await page.goto(DETAIL_URL);
    await expect(
      extractShipments(page, HEADER, { fetchTrackingNumbers: true }),
    ).rejects.toBeInstanceOf(AmazonCheckpointError);
    expect(page.url()).toContain("/checkpoint/");
    expect(trackingRequests).toHaveLength(1);
  });
});
