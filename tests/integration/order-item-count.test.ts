import { existsSync } from "node:fs";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { extractItemCount } from "../../src/amazon/extractors/order-list";
import { ORDER_CSV_COLUMNS } from "../../src/tools/csv-columns";

const envBrowser = process.env.TEST_BROWSER_EXECUTABLE;
const bundledBrowser = chromium.executablePath();
const macOsBrowser =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browserExecutable =
  envBrowser && existsSync(envBrowser)
    ? envBrowser
    : existsSync(bundledBrowser)
      ? bundledBrowser
      : process.platform === "darwin" && existsSync(macOsBrowser)
        ? macOsBrowser
        : undefined;

const describeWithBrowser = browserExecutable ? describe : describe.skip;

describe("order item counts (CSV fallback)", () => {
  it("falls back to detailed items in CSV and leaves unknown counts blank", (): void => {
    const column = ORDER_CSV_COLUMNS.find((c) => c.key === "itemCount");
    expect(column).toBeDefined();
    if (!column) return;
    // Only fields consumed by this column are needed for these regression cases.
    expect(
      column.getValue({ items: [{}, {}, {}, {}, {}] } as Parameters<
        typeof column.getValue
      >[0]),
    ).toBe(5);
    expect(column.getValue({} as Parameters<typeof column.getValue>[0])).toBe(
      "",
    );
    expect(
      column.getValue({ itemCount: 0 } as Parameters<
        typeof column.getValue
      >[0]),
    ).toBe(0);
  });
});

describeWithBrowser("order item counts (browser)", () => {
  let browser: Browser | undefined;
  let page: Page | undefined;

  beforeAll(async (): Promise<void> => {
    if (!browserExecutable) return;
    browser = await chromium.launch({
      headless: true,
      executablePath: browserExecutable,
    });
  }, 15000);

  afterAll(async (): Promise<void> => {
    if (browser) {
      await browser.close();
    }
  }, 15000);

  beforeEach(async (): Promise<void> => {
    if (browser) {
      page = await browser.newPage();
    }
  });

  afterEach(async (): Promise<void> => {
    if (page) {
      await page.close();
      page = undefined;
    }
  });

  async function count(markup: string): Promise<number | undefined> {
    if (!page) return undefined;
    await page.setContent(['<div id="card">', markup, "</div>"].join(""));
    return extractItemCount(page.locator("#card"));
  }

  const cell =
    '<div class="yo-enhanced-grid-cell"><div class="product-grid-image"><a href="/dp/TEST">Product</a></div><span>3</span></div>';

  it("counts grocery product lines without counting quantity badges", async (): Promise<void> => {
    expect(await count(cell.repeat(5))).toBe(5);
  });

  it("includes products hidden by the grid overflow", async (): Promise<void> => {
    expect(
      await count([cell.repeat(11), "<span>and 3 more</span>"].join("")),
    ).toBe(14);
  });

  it("preserves the standard layout count", async (): Promise<void> => {
    expect(
      await count(
        '<div class="a-fixed-left-grid-inner"><a>Image</a><a>Title</a></div>',
      ),
    ).toBe(1);
  });

  it("does not report an unsupported layout as an empty order", async (): Promise<void> => {
    expect(await count("<div>Unknown layout</div>")).toBeUndefined();
  });
});
