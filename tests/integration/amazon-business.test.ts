import { existsSync } from "node:fs";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { AmazonPlugin } from "../../src/amazon/adapter";
import { fetchOrders } from "../../src/tools/fetch-orders";

const bundledBrowser = chromium.executablePath();
const macOsBrowser =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browserExecutable = existsSync(bundledBrowser)
  ? bundledBrowser
  : process.platform === "darwin" && existsSync(macOsBrowser)
    ? macOsBrowser
    : undefined;
const describeWithBrowser = browserExecutable ? describe : describe.skip;

const BUSINESS_SPA_HTML = `<!DOCTYPE html>
<html>
  <head><title>Amazon Business - Your Orders</title></head>
  <body>
    <header>
      <a aria-label="Amazon Business" href="/business">Amazon Business</a>
      <span id="nav-link-accountList-nav-line-1">Hello, Acme Corp</span>
      <span class="abnav-accountfor">Acme Corp Business</span>
    </header>
    <main>
      <select id="timeFilterDropdown" name="timeFilterDropdown">
        <option value="yoLast30Days">Last 30 days</option>
        <option value="2026">2026</option>
        <option value="2025">2025</option>
      </select>
      <select name="selectedB2BGroupKey">
        <option value="B2B:ALL">All Acme Corp orders</option>
      </select>
      <div id="ordersContainer"></div>
      <div id="paginationMount"></div>
    </main>
    <script>
      const PAGES = {
        "2026:1": {
          hasNext: true,
          orders: [
            {
              id: "114-1000001-1000001",
              date: "January 15, 2026",
              total: "$128.50",
              shipTo: "Acme Warehouse",
              status: "Delivered January 17",
              detailHref: "/your-orders/order-details?orderID=114-1000001-1000001&ref=ab_oh",
              invoiceHref: "/gp/css/summary/print.html/ref=ab_inv?orderID=114-1000001-1000001"
            }
          ]
        },
        "2026:2": {
          hasNext: false,
          orders: [
            {
              id: "114-1000002-1000002",
              date: "January 4, 2026",
              total: "$42.00",
              shipTo: "Acme Office",
              status: "Delivered January 6",
              detailHref: "/your-orders/order-details?orderID=114-1000002-1000002&ref=ab_oh",
              invoiceHref: "/gp/css/summary/print.html/ref=ab_inv?orderID=114-1000002-1000002"
            }
          ]
        },
        "2025:1": {
          hasNext: false,
          orders: [
            {
              id: "114-2025001-2025001",
              date: "December 20, 2025",
              total: "$310.00",
              shipTo: "Acme Lab",
              status: "Delivered December 22",
              detailHref: "/your-orders/order-details?orderID=114-2025001-2025001&ref=ab_oh",
              invoiceHref: "/gp/css/summary/print.html/ref=ab_inv?orderID=114-2025001-2025001"
            }
          ]
        }
      };

      function parseHash() {
        const match = location.hash.match(/^#time\\/(\\d{4})\\/pagination\\/(\\d+)\\/?$/);
        if (!match) return { year: "2026", page: 1 };
        return { year: match[1], page: Number(match[2]) };
      }

      function renderFor(year, page) {
        const select = document.getElementById("timeFilterDropdown");
        if (select) select.value = year;
        const container = document.getElementById("ordersContainer");
        const pagination = document.getElementById("paginationMount");
        const entry = PAGES[year + ":" + page];

        setTimeout(() => {
          if (!entry) {
            container.innerHTML = "<p>0 orders placed in " + year + "</p>";
            pagination.innerHTML = "";
            return;
          }
          container.innerHTML = entry.orders.map((order) => \`
            <div class="a-box-group order">
              <div class="yohtmlc-order-id"><span dir="ltr">\${order.id}</span></div>
              <div>ORDER PLACED<br/>\${order.date}</div>
              <div>TOTAL<br/>\${order.total}</div>
              <div>SHIP TO<br/>\${order.shipTo}</div>
              <div class="delivery-box__primary-text">\${order.status}</div>
              <a href="\${order.detailHref}">View order details</a>
              <a href="\${order.invoiceHref}">View invoice</a>
            </div>
          \`).join("");
          pagination.innerHTML = \`
            <ul class="a-pagination">
              <li class="a-last \${entry.hasNext ? "" : "a-disabled"}">
                <a href="#time/\${year}/pagination/\${page + 1}/">Next</a>
              </li>
            </ul>
          \`;
        }, 60);
      }

      function renderFromHash() {
        const { year, page } = parseHash();
        renderFor(year, page);
      }

      window.addEventListener("hashchange", renderFromHash);
      document.getElementById("timeFilterDropdown").addEventListener("change", (event) => {
        const selectedYear = event.target.value;
        location.hash = "#time/" + selectedYear + "/pagination/1/";
      });
      renderFromHash();
    </script>
  </body>
</html>`;

describeWithBrowser("Amazon Business SPA extraction (integration)", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    if (!browserExecutable) throw new Error("Browser executable not available");
    browser = await chromium.launch({
      headless: true,
      executablePath: browserExecutable,
    });
  }, 15000);

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  }, 15000);

  beforeEach(async () => {
    page = await browser.newPage();
  });

  afterEach(async () => {
    if (page) {
      await page.close();
    }
  });

  it("does not misclassify an Amazon Business sign-in page as authenticated", async () => {
    await page.route("**/ap/signin*", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: `<!DOCTYPE html><html><body>
          <div aria-label="Amazon Business">Amazon Business</div>
          <form><input id="ap_email" name="email" /><button id="signInSubmit">Sign in</button></form>
        </body></html>`,
      });
    });

    await page.goto("https://www.amazon.com/ap/signin?openid=1", {
      waitUntil: "domcontentloaded",
    });

    const plugin = new AmazonPlugin();
    const status = await plugin.checkAuthStatus(page, "us");
    expect(status.authenticated).toBe(false);
  });

  it("auto-detects Business accounts, traverses hash pagination and multiple years, and preserves card URLs", async () => {
    await page.route("**/your-orders/orders*", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: `<!DOCTYPE html><html><body>
          <span id="nav-link-accountList-nav-line-1">Hello, Acme Corp</span>
          <span class="abnav-accountfor">Acme Corp Business</span>
          <div id="ordersContainer"></div>
        </body></html>`,
      });
    });

    await page.route("**/gp/css/order-history*", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: BUSINESS_SPA_HTML,
      });
    });

    const plugin = new AmazonPlugin();
    const result = await fetchOrders(page, plugin, {
      region: "us",
      startDate: "2025-12-01",
      endDate: "2026-01-31",
    });

    expect(result.errors).toEqual([]);
    expect(result.orders.map((order) => order.id)).toEqual([
      "114-1000001-1000001",
      "114-1000002-1000002",
      "114-2025001-2025001",
    ]);
    expect(result.orders[0].detailUrl).toBe(
      "https://www.amazon.com/your-orders/order-details?orderID=114-1000001-1000001&ref=ab_oh",
    );
    expect(result.orders[0].invoiceUrl).toBe(
      "https://www.amazon.com/gp/css/summary/print.html/ref=ab_inv?orderID=114-1000001-1000001",
    );
  }, 15000);

  it("falls back to #timeFilterDropdown when a Business SPA ignores the hash year", async () => {
    const dropdownDrivenHtml = BUSINESS_SPA_HTML.replace(
      'const match = location.hash.match(/^#time\\\\/(\\\\d{4})\\\\/pagination\\\\/(\\\\d+)\\\\/?$/);\n        if (!match) return { year: "2026", page: 1 };\n        return { year: match[1], page: Number(match[2]) };',
      'const select = document.getElementById("timeFilterDropdown");\n        const selected = select && select.value !== "yoLast30Days" ? select.value : "2026";\n        return { year: selected, page: 1 };',
    );

    await page.route("**/your-orders/orders*", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: `<!DOCTYPE html><html><body>
          <span class="abnav-accountfor">Acme Corp Business</span>
        </body></html>`,
      });
    });

    await page.route("**/gp/css/order-history*", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: dropdownDrivenHtml,
      });
    });

    const plugin = new AmazonPlugin();
    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(result.errors).toEqual([]);
    expect(result.orders.map((order) => order.id)).toEqual([
      "114-2025001-2025001",
    ]);
  }, 15000);
});
