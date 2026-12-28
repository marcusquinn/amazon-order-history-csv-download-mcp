/**
 * Integration tests for the paginated APX transactions-page layout.
 */

import { Browser, Page, chromium } from "playwright";
import { extractTransactionsFromPage } from "../../src/amazon/extractors/transactions-page";

function transactionPage(
  date: string,
  orderId: string,
  amount: string,
  nextPage?: string,
): string {
  const nextControl = nextPage
    ? `<form action="${nextPage}"><input name="ppw-widgetEvent:DefaultNextPageNavigationEvent" type="submit"></form>`
    : "";

  return `<main>
    <div class="apx-transaction-date-container">${date}</div>
    <div class="apx-transactions-line-item-component-container">
      <span class="a-text-bold">Visa ****1234</span>
      <div class="a-text-right"><span class="a-text-bold">${amount}</span></div>
      <a href="/gp/yourstore/order-details?orderID=${orderId}">Order #${orderId}</a>
      <span>Amazon AU</span>
    </div>
    ${nextControl}
  </main>`;
}

function strategy1Row(
  date: string,
  vendor: string,
  cardInfo: string,
  orderIds: string[],
  amount: string,
  status = "Charged",
  rowIndex?: number,
): string {
  const rowIndexAttr =
    typeof rowIndex === "number" ? ` data-row-index="${rowIndex}"` : "";
  return `<a data-testid="transaction-link" href="#"${rowIndexAttr}>
    <span data-testid="text">${date}</span>
    <span data-testid="text">·</span>
    <span data-testid="text">${vendor}</span>
    <div data-testid="text">${orderIds.map((id) => `Order #${id}`).join(" ")}</div>
    <div class="a-text-right"><span class="a-text-bold">${amount}</span></div>
    <span data-testid="method-details-name">${cardInfo}</span>
    <span>${status}</span>
  </a>`;
}

describe("APX transactions-page extraction", () => {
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

  it("collects each APX page and preserves signed refund amounts", async () => {
    if (!browser) return;

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      const requestUrl = new URL(route.request().url());
      const isNextPage = requestUrl.searchParams.has(
        "ppw-widgetEvent:DefaultNextPageNavigationEvent",
      );
      const body = isNextPage
        ? transactionPage("27 June 2026", "222-2222222-2222222", "-$47.99")
        : transactionPage(
            "28 June 2026",
            "111-1111111-1111111",
            "+$93.59",
            "/cpe/yourpayments/transactions?page=2",
          );
      await route.fulfill({ contentType: "text/html", body });
    });

    const transactions = await extractTransactionsFromPage(page, "au", {
      maxScrolls: 3,
    });

    expect(transactions).toHaveLength(2);
    expect(transactions[0]).toMatchObject({
      orderIds: ["111-1111111-1111111"],
      amount: { amount: 93.59, currency: "AUD" },
      platformData: { isRefund: true },
    });
    expect(transactions[1]).toMatchObject({
      orderIds: ["222-2222222-2222222"],
      amount: { amount: -47.99, currency: "AUD" },
    });
  });

  it("stops when an enabled next control does not change the page", async () => {
    if (!browser) return;

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: `${transactionPage("28 June 2026", "111-1111111-1111111", "-$10.00")}
          <input name="ppw-widgetEvent:DefaultNextPageNavigationEvent" type="button">`,
      });
    });

    const transactions = await extractTransactionsFromPage(page, "au", {
      maxScrolls: 3,
    });

    expect(transactions).toHaveLength(1);
  }, 15000);

  it("extracts data-testid rows including digital D01 order IDs", async () => {
    if (!browser) return;

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<main>${strategy1Row(
          "Dec 18, 2026",
          "Audible",
          "Chase Sapphire Preferred •••• 0186",
          ["D01-7948686-6169826"],
          "-$14.95",
        )}</main>`,
      });
    });

    const transactions = await extractTransactionsFromPage(page, "us", {
      maxScrolls: 1,
    });

    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      orderIds: ["D01-7948686-6169826"],
      vendor: "Audible",
      cardInfo: "Chase Sapphire Preferred •••• 0186",
      amount: { amount: -14.95, currency: "USD" },
    });
  }, 20000);

  it("keeps accumulating older virtualized rows even when the DOM row count shrinks or stays the same", async () => {
    if (!browser) return;

    const batches = [
      [
        strategy1Row(
          "Dec 27, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["111-1111111-1111111"],
          "-$10.00",
          "Charged",
          0,
        ),
        strategy1Row(
          "Dec 26, 2026",
          "Audible",
          "Chase Sapphire Preferred •••• 0186",
          ["D01-7948686-6169826"],
          "-$14.95",
          "Charged",
          1,
        ),
      ],
      [
        strategy1Row(
          "Dec 25, 2026",
          "AMZN Mktp US",
          "Prime Visa •••• 5373",
          ["222-2222222-2222222"],
          "-$20.00",
          "Charged",
          2,
        ),
        strategy1Row(
          "Dec 24, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["333-3333333-3333333"],
          "+$5.00",
          "Refunded",
          3,
        ),
      ],
      [
        strategy1Row(
          "Dec 23, 2026",
          "AMZN Mktp US",
          "Prime Visa •••• 5373",
          ["444-4444444-4444444"],
          "-$30.00",
          "Charged",
          4,
        ),
        strategy1Row(
          "Dec 22, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["555-5555555-5555555"],
          "-$40.00",
          "Charged",
          5,
        ),
      ],
      [
        strategy1Row(
          "Dec 21, 2026",
          "AMZN Mktp US",
          "Prime Visa •••• 5373",
          ["666-6666666-6666666"],
          "-$50.00",
          "Charged",
          6,
        ),
        strategy1Row(
          "Dec 20, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["777-7777777-7777777"],
          "-$60.00",
          "Charged",
          7,
        ),
      ],
      [
        strategy1Row(
          "Dec 19, 2026",
          "AMZN Mktp US",
          "Prime Visa •••• 5373",
          ["888-8888888-8888888"],
          "-$70.00",
          "Charged",
          8,
        ),
        strategy1Row(
          "Dec 18, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["999-9999999-9999999"],
          "-$80.00",
          "Charged",
          9,
        ),
      ],
    ];

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      const body = `<main id="rows"></main>
        <script>
          const batches = ${JSON.stringify(batches)};
          let batch = 0;
          const root = document.getElementById("rows");
          const render = () => { root.innerHTML = batches[batch].join(""); };
          render();
          window.addEventListener("wheel", (event) => {
            event.preventDefault();
            if (batch < batches.length - 1) {
              batch += 1;
              render();
            }
          }, { passive: false });
        </script>`;
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body,
      });
    });

    const transactions = await extractTransactionsFromPage(page, "us", {
      maxScrolls: 4,
    });

    expect(transactions).toHaveLength(8);
    expect(transactions.map((t) => t.orderIds.join(","))).toEqual([
      "111-1111111-1111111",
      "D01-7948686-6169826",
      "222-2222222-2222222",
      "333-3333333-3333333",
      "444-4444444-4444444",
      "555-5555555-5555555",
      "666-6666666-6666666",
      "777-7777777-7777777",
    ]);
    expect(transactions.find((t) => t.orderIds.includes("333-3333333-3333333")))
      .toMatchObject({
        amount: { amount: 5, currency: "USD" },
        platformData: { isRefund: true },
      });
  }, 20000);

  it("aborts with a human-verification error when the transactions page redirects to a checkpoint", async () => {
    if (!browser) return;

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      await route.fulfill({
        status: 302,
        headers: {
          location: "https://www.amazon.com/checkpoint/continue?token=test",
        },
      });
    });
    await page.route("**/checkpoint/**", async (route) => {
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<html><body><h1>Verify your identity</h1></body></html>",
      });
    });

    await expect(
      extractTransactionsFromPage(page, "us", { maxScrolls: 1 }),
    ).rejects.toThrow("human verification (checkpoint)");
  });

  it("preserves identical transactions across overlapping anchored scroll windows", async () => {
    if (!browser) return;

    const identicalRow = (rowIndex: number): string =>
      strategy1Row(
        "Dec 27, 2026",
        "Amazon.com",
        "Prime Visa •••• 5373",
        ["111-1111111-1111111"],
        "-$10.00",
        "Charged",
        rowIndex,
      );
    const batches = [
      [identicalRow(0), identicalRow(1)],
      [identicalRow(1), identicalRow(2)],
      [identicalRow(2)],
    ];

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      const body = `<main id="rows"></main>
        <script>
          const batches = ${JSON.stringify(batches)};
          let batch = 0;
          const root = document.getElementById("rows");
          const render = () => { root.innerHTML = batches[batch].join(""); };
          render();
          window.addEventListener("wheel", (event) => {
            event.preventDefault();
            if (batch < batches.length - 1) {
              batch += 1;
              render();
            }
          }, { passive: false });
        </script>`;
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body,
      });
    });

    const transactions = await extractTransactionsFromPage(page, "us", {
      maxScrolls: 2,
    });

    expect(transactions).toHaveLength(3);
    expect(
      transactions.map((t) => ({
        orderId: t.orderIds[0],
        amount: t.amount.amount,
      })),
    ).toEqual([
      { orderId: "111-1111111-1111111", amount: -10 },
      { orderId: "111-1111111-1111111", amount: -10 },
      { orderId: "111-1111111-1111111", amount: -10 },
    ]);
  });

  it("treats status changes as metadata across overlapping unanchored windows", async () => {
    if (!browser) return;

    const rows = [
      strategy1Row(
        "Dec 27, 2026",
        "Amazon.com",
        "Prime Visa •••• 5373",
        ["111-1111111-1111111"],
        "-$10.00",
        "Pending",
      ),
      strategy1Row(
        "Dec 26, 2026",
        "Amazon.com",
        "Prime Visa •••• 5373",
        ["222-2222222-2222222"],
        "-$20.00",
        "Charged",
      ),
    ];
    const batches = [
      rows,
      [
        strategy1Row(
          "Dec 27, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["111-1111111-1111111"],
          "-$10.00",
          "Charged",
        ),
        ...rows.slice(1),
        strategy1Row(
          "Dec 25, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["333-3333333-3333333"],
          "-$30.00",
          "Charged",
        ),
      ],
      [
        strategy1Row(
          "Dec 24, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["444-4444444-4444444"],
          "-$40.00",
          "Charged",
        ),
      ],
    ];

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      const body = `<main id="rows"></main>
        <script>
          const batches = ${JSON.stringify(batches)};
          let batch = 0;
          const root = document.getElementById("rows");
          const render = () => { root.innerHTML = batches[batch].join(""); };
          render();
          window.addEventListener("wheel", (event) => {
            event.preventDefault();
            if (batch < batches.length - 1) {
              batch += 1;
              render();
            }
          }, { passive: false });
        </script>`;
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body,
      });
    });

    const transactions = await extractTransactionsFromPage(page, "us", {
      maxScrolls: 2,
    });

    expect(transactions).toHaveLength(3);
    expect(transactions.map((t) => t.orderIds[0])).toEqual([
      "111-1111111-1111111",
      "222-2222222-2222222",
      "333-3333333-3333333",
    ]);
    expect(transactions[0].platformData.status).toBe("Charged");
  }, 20000);

  it("aborts when a client-side redirect lands on a checkpoint during initial render", async () => {
    if (!browser) return;

    await page.route("**/cpe/yourpayments/transactions**", async (route) => {
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<main>${strategy1Row(
          "Dec 27, 2026",
          "Amazon.com",
          "Prime Visa •••• 5373",
          ["111-1111111-1111111"],
          "-$10.00",
        )}<script>setTimeout(() => { location.href = "/checkpoint/continue?token=client"; }, 100);</script></main>`,
      });
    });
    await page.route("**/checkpoint/**", async (route) => {
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<html><body><h1>Verify your identity</h1></body></html>",
      });
    });

    await expect(
      extractTransactionsFromPage(page, "us", { maxScrolls: 1 }),
    ).rejects.toThrow("human verification (checkpoint)");
  });
});
