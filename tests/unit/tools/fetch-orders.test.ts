import type { Page } from "playwright";
import type { AmazonPlugin } from "../../../src/amazon/adapter";
import { AmazonCheckpointError } from "../../../src/amazon/checkpoint";
import { extractFromInvoice } from "../../../src/amazon/extractors/invoice";
import {
  extractOrderDetails,
  extractOrderHeaders,
  goToNextPage,
  hasNextPage,
} from "../../../src/amazon/extractors";
import type { OrderHeader } from "../../../src/core/types/order";
import type { OrderListParams } from "../../../src/core/types/platform";
import {
  fetchOrders,
  MAX_ORDER_LIST_PAGES,
} from "../../../src/tools/fetch-orders";

jest.mock("../../../src/amazon/extractors/invoice", () => ({
  extractFromInvoice: jest.fn(),
}));

jest.mock("../../../src/amazon/extractors", () => ({
  extractOrderDetails: jest.fn(),
  extractOrderHeaders: jest.fn(),
  goToNextPage: jest.fn(),
  hasNextPage: jest.fn(),
}));

jest.mock("../../../src/amazon/business", () => {
  const actual = jest.requireActual("../../../src/amazon/business");
  return {
    ...actual,
    hasPaginationContainer: jest.fn(),
    waitForOrderCardsChange: jest.fn(),
  };
});

import {
  hasPaginationContainer,
  waitForOrderCardsChange,
} from "../../../src/amazon/business";

const mockedExtractOrderDetails = jest.mocked(extractOrderDetails);
const mockedExtractOrderHeaders = jest.mocked(extractOrderHeaders);
const mockedGoToNextPage = jest.mocked(goToNextPage);
const mockedHasNextPage = jest.mocked(hasNextPage);
const mockedHasPaginationContainer = jest.mocked(hasPaginationContainer);
const mockedWaitForOrderCardsChange = jest.mocked(waitForOrderCardsChange);

function order(id: string, date: Date | null): OrderHeader {
  return {
    id,
    orderId: id,
    date,
    total: {
      amount: 10,
      currency: "USD",
      currencySymbol: "$",
      formatted: "$10.00",
    },
    detailUrl: `https://www.amazon.com/order-details/${id}`,
    platform: "amazon",
    region: "us",
  };
}

describe("fetchOrders date range orchestration", () => {
  let currentUrl: string;
  let page: Page;
  let plugin: AmazonPlugin;
  let getOrderListUrl: jest.Mock<string, [string, OrderListParams]>;
  let checkAuthStatus: jest.Mock;
  let extractTransactions: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    currentUrl = "about:blank";
    page = {
      goto: jest.fn(async (url: string) => {
        currentUrl = url;
        return null;
      }),
      locator: jest.fn(() => {
        const locator: {
          first: jest.Mock;
          count: jest.Mock;
          textContent: jest.Mock;
        } = {
          first: jest.fn(),
          count: jest.fn().mockResolvedValue(0),
          textContent: jest.fn().mockResolvedValue(""),
        };
        locator.first.mockReturnValue(locator);
        return locator;
      }),
      waitForSelector: jest.fn().mockResolvedValue(null),
      url: jest.fn(() => currentUrl),
    } as unknown as Page;

    getOrderListUrl = jest.fn(
      (_region: string, params: OrderListParams) =>
        `https://www.amazon.com/your-orders/orders?year=${params.year}`,
    );
    checkAuthStatus = jest.fn().mockResolvedValue({
      authenticated: true,
      region: "us",
      message: "Authenticated",
    });
    extractTransactions = jest.fn().mockResolvedValue([]);
    plugin = {
      getOrderListUrl,
      checkAuthStatus,
      extractTransactions,
    } as unknown as AmazonPlugin;

    mockedExtractOrderDetails.mockResolvedValue({} as never);
    mockedHasNextPage.mockResolvedValue(false);
    mockedGoToNextPage.mockResolvedValue(true);
    mockedHasPaginationContainer.mockResolvedValue(false);
    mockedWaitForOrderCardsChange.mockResolvedValue(true);
  });

  it("visits each inclusive year newest first and filters before enrichment", async () => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([
        order("too-new", new Date(2025, 0, 2)),
        order("new-year", new Date(2025, 0, 1)),
        order("missing-date", null),
        order("invalid-date", new Date(Number.NaN)),
      ])
      .mockResolvedValueOnce([
        order("old-year", new Date(2024, 11, 31)),
        order("too-old", new Date(2024, 11, 30)),
      ]);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 1999,
      startDate: "2024-12-31",
      endDate: "2025-01-01",
      includeTransactions: true,
      useInvoice: false,
    });

    expect(getOrderListUrl.mock.calls.map(([, params]) => params.year)).toEqual(
      [2025, 2024],
    );
    expect(result.orders.map(({ id }) => id)).toEqual(["new-year", "old-year"]);
    expect(result.errors).toEqual([
      "Excluded 2 orders with missing or invalid dates from the bounded result.",
    ]);
    expect(extractTransactions).toHaveBeenCalledTimes(2);
    expect(
      extractTransactions.mock.calls.map(([, header]) => header.id),
    ).toEqual(["new-year", "old-year"]);
  });

  it("applies maxOrders only after filtering and stops all traversal", async () => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([
        order("out-of-range", new Date(2023, 11, 31)),
        order("first", new Date(2025, 5, 1)),
      ])
      .mockResolvedValueOnce([order("second", new Date(2025, 4, 1))]);
    mockedHasNextPage.mockResolvedValueOnce(true);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      startDate: "2024-12-01",
      endDate: "2025-12-31",
      maxOrders: 2,
    });

    expect(result.orders.map(({ id }) => id)).toEqual(["first", "second"]);
    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(2);
    expect(mockedGoToNextPage).toHaveBeenCalledTimes(1);
    expect(getOrderListUrl).toHaveBeenCalledTimes(1);
    expect(getOrderListUrl.mock.calls[0][1].year).toBe(2025);
  });

  it("visits the current year back through the start year for a start-only bound", async () => {
    const currentYear = new Date().getFullYear();
    const startYear = currentYear - 2;
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([order("current", new Date(currentYear, 6, 1))])
      .mockResolvedValueOnce([order("middle", new Date(currentYear - 1, 6, 1))])
      .mockResolvedValueOnce([
        order("start", new Date(startYear, 5, 1)),
        order("before-start", new Date(startYear, 4, 31)),
      ]);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      startDate: `${startYear}-06-01`,
    });

    expect(getOrderListUrl.mock.calls.map(([, params]) => params.year)).toEqual(
      [currentYear, currentYear - 1, startYear],
    );
    expect(result.orders.map(({ id }) => id)).toEqual([
      "current",
      "middle",
      "start",
    ]);
  });

  it("visits only the end-date year for an end-only bound", async () => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("included", new Date(2022, 2, 1)),
      order("excluded", new Date(2022, 2, 2)),
    ]);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      endDate: "2022-03-01",
    });

    expect(getOrderListUrl).toHaveBeenCalledTimes(1);
    expect(getOrderListUrl.mock.calls[0][1].year).toBe(2022);
    expect(result.orders.map(({ id }) => id)).toEqual(["included"]);
  });

  it.each([
    {
      options: { startDate: "2024-02-30" },
      error: "Invalid start date",
    },
    {
      options: { endDate: "not-a-date" },
      error: "Invalid end date",
    },
    {
      options: { startDate: "2025-01-01", endDate: "2024-12-31" },
      error: "Invalid date range",
    },
  ])("rejects $error before browser navigation", async ({ options, error }) => {
    const result = await fetchOrders(page, plugin, {
      region: "us",
      ...options,
    });

    expect(result.errors[0]).toContain(error);
    expect(page.goto).not.toHaveBeenCalled();
    expect(getOrderListUrl).not.toHaveBeenCalled();
    expect(checkAuthStatus).not.toHaveBeenCalled();
  });

  it("preserves explicit-year behavior when no date bounds are supplied", async () => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("dated", new Date(2021, 0, 1)),
      order("undated", null),
    ]);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2021,
    });

    expect(getOrderListUrl).toHaveBeenCalledWith("us", { year: 2021 });
    expect(result.orders.map(({ id }) => id)).toEqual(["dated", "undated"]);
    expect(result.errors).toEqual([]);
  });

  it("stops pagination when repeated URL and order IDs indicate a non-advancing page", async () => {
    const repeatedPage = [
      order("111-1111111-1111111", new Date(2025, 3, 1)),
      order("222-2222222-2222222", new Date(2025, 3, 2)),
    ];
    mockedExtractOrderHeaders.mockResolvedValue(repeatedPage);
    mockedHasNextPage.mockResolvedValue(true);
    mockedGoToNextPage.mockResolvedValue(true);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(2);
    expect(mockedGoToNextPage).toHaveBeenCalledTimes(1);
    expect(result.orders.map(({ id }) => id)).toEqual([
      "111-1111111-1111111",
      "222-2222222-2222222",
    ]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("repeated page content");
  });

  it("stops pagination on an empty page after page 1", async () => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([
        order("111-1111111-1111111", new Date(2025, 3, 1)),
      ])
      .mockResolvedValue([]);
    mockedHasNextPage.mockResolvedValue(true);
    mockedGoToNextPage.mockResolvedValue(true);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(2);
    expect(mockedGoToNextPage).toHaveBeenCalledTimes(1);
    expect(result.orders.map(({ id }) => id)).toEqual(["111-1111111-1111111"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("no orders extracted");
  });

  it("stops pagination at MAX_ORDER_LIST_PAGES when hasNextPage never becomes false", async () => {
    let callCount = 0;
    mockedExtractOrderHeaders.mockImplementation(async () => {
      callCount++;
      return [order(`order-${callCount}`, new Date(2025, 0, 1))];
    });
    mockedHasNextPage.mockResolvedValue(true);
    mockedGoToNextPage.mockImplementation(async () => {
      currentUrl = `https://www.amazon.com/your-orders/orders?year=2025&startIndex=${callCount * 10}`;
      return true;
    });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(
      MAX_ORDER_LIST_PAGES,
    );
    expect(mockedGoToNextPage).toHaveBeenCalledTimes(MAX_ORDER_LIST_PAGES - 1);
    expect(result.orders).toHaveLength(MAX_ORDER_LIST_PAGES);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(
      `maximum page limit (${MAX_ORDER_LIST_PAGES})`,
    );
  });

  it("collects all distinct pages cleanly during normal multi-page traversal", async () => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([order("page-1-a", new Date(2025, 4, 3))])
      .mockResolvedValueOnce([order("page-2-a", new Date(2025, 4, 2))])
      .mockResolvedValueOnce([order("page-3-a", new Date(2025, 4, 1))]);
    mockedHasNextPage
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    mockedGoToNextPage
      .mockImplementationOnce(async () => {
        currentUrl =
          "https://www.amazon.com/your-orders/orders?year=2025&startIndex=10";
        return true;
      })
      .mockImplementationOnce(async () => {
        currentUrl =
          "https://www.amazon.com/your-orders/orders?year=2025&startIndex=20";
        return true;
      });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(3);
    expect(mockedGoToNextPage).toHaveBeenCalledTimes(2);
    expect(result.orders.map(({ id }) => id)).toEqual([
      "page-1-a",
      "page-2-a",
      "page-3-a",
    ]);
    expect(result.errors).toEqual([]);
  });

  it.each(["empty", "throws", "navigation fails", "shorter", "complete"])(
    "retains invoice rows when the detail fallback is %s",
    async (scenario): Promise<void> => {
      const header = {
        ...order("123-1234567-1234567", new Date(2025, 0, 1)),
        itemCount: 3,
      };
      mockedExtractOrderHeaders.mockResolvedValue([header]);
      const invoiceItems = ["Product A", "Product B"].map((name) => ({
        name,
        quantity: 1,
        unitPrice: header.total,
      }));
      jest
        .mocked(extractFromInvoice)
        .mockResolvedValue({ orderId: header.id, items: invoiceItems });
      const detailItems =
        scenario === "complete"
          ? ["Detail A", "Detail B", "Detail C"].map((name) => ({ name }))
          : scenario === "shorter"
            ? [{ name: "Detail A" }]
            : [];
      const extractItems =
        scenario === "throws"
          ? jest.fn().mockRejectedValue(new Error("Unsupported layout"))
          : jest.fn().mockResolvedValue(detailItems);
      Object.assign(plugin, { extractItems });
      if (scenario === "navigation fails") {
        jest.mocked(page.goto).mockImplementation(async (url) => {
          if (String(url) === header.detailUrl)
            throw new Error("Navigation failed");
          currentUrl = String(url);
          return null;
        });
      }
      const result = await fetchOrders(page, plugin, {
        region: "us",
        year: 2025,
        includeItems: true,
        useInvoice: true,
      });
      expect(result.items.map((item) => item.name)).toEqual(
        scenario === "complete"
          ? ["Detail A", "Detail B", "Detail C", "Product A", "Product B"]
          : ["Product A", "Product B"],
      );
      expect(result.orders[0].items).toEqual(result.items);
      if (scenario === "throws" || scenario === "navigation fails")
        expect(result.errors.join(" ")).toContain("detail fallback failed");
      if (scenario === "empty" || scenario === "shorter")
        expect(result.errors.join(" ")).not.toContain("detail fallback failed");
      if (scenario === "complete") expect(result.errors).toEqual([]);
      else
        expect(result.errors.join(" ")).toContain(
          "verify receipt completeness",
        );
    },
  );

  it("retries once when a bounded post-login page initially renders all cards without dates", async (): Promise<void> => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([
        order("recent-1", null),
        order("recent-2", null),
      ])
      .mockResolvedValueOnce([
        order("recent-1", new Date(2026, 9, 31)),
        order("recent-2", new Date(2026, 9, 30)),
      ]);

    const result = await fetchOrders(page, plugin, {
      region: "de",
      startDate: "2026-10-01",
      endDate: "2026-10-31",
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(2);
    expect(result.orders.map(({ id }) => id)).toEqual(["recent-1", "recent-2"]);
    expect(result.errors).toEqual([]);
  });

  it("still excludes undated orders when the single retry also finds no dates", async (): Promise<void> => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([order("undated-1", null)])
      .mockResolvedValueOnce([order("undated-1", null)]);

    const result = await fetchOrders(page, plugin, {
      region: "de",
      startDate: "2026-10-01",
      endDate: "2026-10-31",
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(2);
    expect(result.orders).toEqual([]);
    expect(result.errors).toEqual([
      "Excluded 1 order with missing or invalid dates from the bounded result.",
    ]);
  });

  it("switches to Amazon Business hash-routed order URLs across multiple years when Business is detected", async (): Promise<void> => {
    checkAuthStatus.mockResolvedValue({
      authenticated: true,
      region: "us",
      isBusiness: true,
      message: "Authenticated (Amazon Business)",
    });

    mockedExtractOrderHeaders
      .mockResolvedValueOnce([order("111-2026001-0000001", new Date(2026, 0, 5))])
      .mockResolvedValueOnce([order("111-2025001-0000001", new Date(2025, 11, 20))]);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      startDate: "2025-12-01",
      endDate: "2026-01-31",
    });

    const visitedUrls = jest
      .mocked(page.goto)
      .mock.calls.map(([url]) => String(url));
    expect(visitedUrls).toEqual([
      "https://www.amazon.com/your-orders/orders?year=2026",
      "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2026/pagination/1/",
      "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2025/pagination/1/",
    ]);
    expect(result.orders.map(({ id }) => id)).toEqual([
      "111-2026001-0000001",
      "111-2025001-0000001",
    ]);
    expect(result.errors).toEqual([]);
  });

  it("passes previous order IDs and hash fallback URL to goToNextPage on Business accounts", async (): Promise<void> => {
    checkAuthStatus.mockResolvedValue({
      authenticated: true,
      region: "us",
      isBusiness: true,
      message: "Authenticated (Amazon Business)",
    });
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([order("111-2026001-0000001", new Date(2026, 2, 10))])
      .mockResolvedValueOnce([order("111-2026002-0000002", new Date(2026, 2, 1))]);
    mockedHasNextPage
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2026,
    });

    expect(mockedGoToNextPage).toHaveBeenCalledWith(page, {
      previousOrderIds: ["111-2026001-0000001"],
      businessNextUrl:
        "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2026/pagination/2/",
    });
    expect(result.orders.map(({ id }) => id)).toEqual([
      "111-2026001-0000001",
      "111-2026002-0000002",
    ]);
    expect(result.errors).toEqual([]);
  });

  it("records a checkpoint when order header extraction redirects before returning an empty page", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockImplementationOnce(async () => {
      currentUrl = "https://www.amazon.com/checkpoint/continue?token=headers";
      return [];
    });
    const progress = jest.fn();

    const result = await fetchOrders(page, plugin, {
      region: "us",
      startDate: "2025-01-01",
      endDate: "2025-12-31",
      onProgress: progress,
    });

    expect(result.orders).toEqual([]);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("human verification (checkpoint)");
    const messages = progress.mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => message.includes("Stopped:"))).toBe(
      true,
    );
    expect(messages.some((message) => message.includes("Complete!"))).toBe(
      false,
    );
  });

  it("records a checkpoint during the bounded undated-card retry", async (): Promise<void> => {
    mockedExtractOrderHeaders
      .mockResolvedValueOnce([order("undated-1", null)])
      .mockImplementationOnce(async () => {
        currentUrl = "https://www.amazon.com/checkpoint/continue?token=retry";
        return [];
      });

    const result = await fetchOrders(page, plugin, {
      region: "de",
      startDate: "2026-10-01",
      endDate: "2026-10-31",
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(2);
    expect(result.orders).toEqual([]);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("human verification (checkpoint)");
  });

  it("reports a checkpoint instead of a generic fetch error when navigation rejects onto a checkpoint", async (): Promise<void> => {
    jest.mocked(page.goto).mockImplementation(async (url) => {
      if (String(url).includes("year=2025")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=outer-catch";
        throw new Error("Navigation failed");
      }
      currentUrl = String(url);
      return null;
    });
    const progress = jest.fn();

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      onProgress: progress,
    });

    expect(result.orders).toEqual([]);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors.join(" ")).toContain("Fetch error");
    expect(result.errors.join(" ")).toContain(
      "human verification (checkpoint)",
    );
    const messages = progress.mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => message.includes("Stopped:"))).toBe(
      true,
    );
  });

  it("records a checkpoint thrown by shipment extraction in single-order mode", async (): Promise<void> => {
    jest.mocked(extractFromInvoice).mockResolvedValue({
      orderId: "111-1111111-1111111",
      items: [
        {
          asin: "B000000001",
          name: "Item",
          quantity: 1,
          unitPrice: {
            amount: 10,
            currency: "USD",
            currencySymbol: "$",
            formatted: "$10.00",
          },
        },
      ],
    } as never);
    const extractShipments = jest
      .fn()
      .mockRejectedValue(
        new AmazonCheckpointError("while loading tracking page"),
      );
    Object.assign(plugin, { extractShipments });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      orderId: "111-1111111-1111111",
      includeShipments: true,
    });

    expect(extractShipments).toHaveBeenCalledTimes(1);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(
      "while extracting shipments for order 111-1111111-1111111",
    );
  });

  it("records a checkpoint thrown by shipment extraction in invoice mode and skips remaining orders", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    jest.mocked(extractFromInvoice).mockResolvedValue({
      orderId: "111-1111111-1111111",
      items: [{ name: "Item", quantity: 1 }],
    } as never);
    const extractShipments = jest
      .fn()
      .mockRejectedValue(new AmazonCheckpointError("while loading tracking"));
    Object.assign(plugin, { extractShipments });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeShipments: true,
    });

    expect(jest.mocked(extractFromInvoice)).toHaveBeenCalledTimes(1);
    expect(extractShipments).toHaveBeenCalledTimes(1);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors[0]).toContain(
      "while extracting shipments for order 111-1111111-1111111",
    );
  });

  it("records a checkpoint thrown by shipment extraction in detail mode and skips remaining orders", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    const extractShipments = jest
      .fn()
      .mockRejectedValue(new AmazonCheckpointError("while loading tracking"));
    const extractItems = jest.fn().mockResolvedValue([]);
    Object.assign(plugin, { extractShipments, extractItems });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeShipments: true,
      useInvoice: false,
    });

    expect(extractShipments).toHaveBeenCalledTimes(1);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors[0]).toContain(
      "while extracting shipments for order 111-1111111-1111111",
    );
  });

  it("aborts immediately when order history redirects to a human verification checkpoint", async (): Promise<void> => {
    jest.mocked(page.goto).mockImplementation(async () => {
      currentUrl = "https://www.amazon.com/checkpoint/continue?token=abc";
      return null;
    });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(getOrderListUrl).toHaveBeenCalledTimes(1);
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(checkAuthStatus).not.toHaveBeenCalled();
    expect(mockedExtractOrderHeaders).not.toHaveBeenCalled();
    expect(result.orders).toEqual([]);
    expect(result.errors).toEqual([
      expect.stringContaining("human verification (checkpoint)"),
    ]);
  });

  it("stops traversing years and skips detail extraction when pagination lands on a checkpoint", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 1)),
    ]);
    mockedHasNextPage.mockResolvedValueOnce(true);
    mockedGoToNextPage.mockImplementationOnce(async () => {
      currentUrl = "https://www.amazon.com/checkpoint/continue?token=paged";
      return true;
    });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      startDate: "2024-01-01",
      endDate: "2025-12-31",
      includeItems: true,
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(1);
    expect(mockedGoToNextPage).toHaveBeenCalledTimes(1);
    expect(getOrderListUrl).toHaveBeenCalledTimes(1);
    expect(jest.mocked(extractFromInvoice)).not.toHaveBeenCalled();
    expect(result.orders.map(({ id }) => id)).toEqual([
      "111-1111111-1111111",
    ]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("during pagination for 2025");
  });

  it("stops remaining orders when an invoice page redirects to a checkpoint", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    jest.mocked(extractFromInvoice).mockImplementation(async (_page, header) => {
      currentUrl = "https://www.amazon.com/checkpoint/continue?token=detail";
      return { orderId: header.orderId } as never;
    });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeItems: true,
    });

    expect(jest.mocked(extractFromInvoice)).toHaveBeenCalledTimes(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("on order 111-1111111-1111111");
    expect(result.errors[0]).toContain("stopped remaining orders");
  });

  it("reports a checkpoint in single-order mode", async (): Promise<void> => {
    jest.mocked(extractFromInvoice).mockImplementation(async (_page, header) => {
      currentUrl = "https://www.amazon.com/checkpoint/continue?token=single";
      return { orderId: header.orderId } as never;
    });

    const progress = jest.fn();
    const result = await fetchOrders(page, plugin, {
      region: "us",
      orderId: "111-1111111-1111111",
      onProgress: progress,
    });

    expect(result.orders).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(
      "while loading order 111-1111111-1111111",
    );
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(progress.mock.calls.map(([message]) => String(message))).not.toContain(
      expect.stringContaining("Complete!"),
    );
  });

  it("reports a checkpoint when single-order detail fallback navigates", async (): Promise<void> => {
    jest.mocked(extractFromInvoice).mockResolvedValue({
      orderId: "111-1111111-1111111",
      items: [],
    } as never);
    jest.mocked(page.goto).mockImplementation(async (url) => {
      currentUrl = String(url);
      if (String(url).includes("order-details")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=single-detail";
      }
      return null;
    });
    const extractItems = jest.fn().mockResolvedValue([]);
    Object.assign(plugin, { extractItems });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      orderId: "111-1111111-1111111",
      includeShipments: true,
    });

    expect(extractItems).not.toHaveBeenCalled();
    expect(result.orders).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("human verification (checkpoint)");
    expect(result.errors[0]).toContain("detail page");
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
  });

  it("records a checkpoint after the Business hash probe before waiting for cards", async (): Promise<void> => {
    checkAuthStatus.mockResolvedValue({
      authenticated: true,
      region: "us",
      isBusiness: true,
      message: "Authenticated (Amazon Business)",
    });
    const headers = Array.from({ length: 10 }, (_, index) =>
      order(`111-20250${index}-000000${index}`, new Date(2025, 3, 20 - index)),
    );
    mockedExtractOrderHeaders.mockResolvedValue(headers);
    mockedHasNextPage.mockResolvedValue(false);
    mockedHasPaginationContainer.mockResolvedValue(false);
    jest.mocked(page.goto).mockImplementation(async (url) => {
      currentUrl = String(url);
      if (String(url).includes("/pagination/2/")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=business-probe";
      }
      return null;
    });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(result.orders).toHaveLength(10);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("human verification (checkpoint)");
    expect(mockedWaitForOrderCardsChange).not.toHaveBeenCalled();
    expect(
      jest
        .mocked(page.goto)
        .mock.calls.some(([url]) => String(url).includes("/pagination/2/")),
    ).toBe(true);
  });

  it("records a checkpoint before treating failed Business pagination as normal end", async (): Promise<void> => {
    checkAuthStatus.mockResolvedValue({
      authenticated: true,
      region: "us",
      isBusiness: true,
      message: "Authenticated (Amazon Business)",
    });
    mockedExtractOrderHeaders.mockResolvedValue([
      order("111-2025001-0000001", new Date(2025, 4, 1)),
    ]);
    mockedHasNextPage.mockResolvedValueOnce(true);
    mockedGoToNextPage.mockImplementationOnce(async () => {
      currentUrl =
        "https://www.amazon.com/checkpoint/continue?token=business-pagination";
      return false;
    });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
    });

    expect(mockedExtractOrderHeaders).toHaveBeenCalledTimes(1);
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("during pagination for 2025");
  });

  it("stops the order loop when the invoice detail fallback lands on a checkpoint", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    jest.mocked(extractFromInvoice).mockResolvedValue({
      orderId: "111-1111111-1111111",
      items: [],
    } as never);
    jest.mocked(page.goto).mockImplementation(async (url) => {
      currentUrl = String(url);
      if (String(url).includes("111-1111111-1111111")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=detail-fallback";
      }
      return null;
    });
    const extractItems = jest.fn().mockResolvedValue([]);
    Object.assign(plugin, { extractItems });
    const progress = jest.fn();

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeItems: true,
      onProgress: progress,
    });

    expect(jest.mocked(extractFromInvoice)).toHaveBeenCalledTimes(1);
    expect(extractItems).not.toHaveBeenCalled();
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(
      "detail fallback for order 111-1111111-1111111",
    );
    const messages = progress.mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => message.includes("Stopped:"))).toBe(true);
    expect(messages.some((message) => message.includes("Complete!"))).toBe(false);
  });

  it("stops the order loop when shipments navigation lands on a checkpoint", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    jest.mocked(extractFromInvoice).mockResolvedValue({
      orderId: "111-1111111-1111111",
      items: [],
    } as never);
    jest.mocked(page.goto).mockImplementation(async (url) => {
      currentUrl = String(url);
      if (String(url).includes("111-1111111-1111111")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=shipments-nav";
      }
      return null;
    });
    const extractShipments = jest.fn().mockResolvedValue([]);
    Object.assign(plugin, { extractShipments });

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeShipments: true,
    });

    expect(jest.mocked(extractFromInvoice)).toHaveBeenCalledTimes(1);
    expect(extractShipments).not.toHaveBeenCalled();
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("shipments page for order 111-1111111-1111111");
  });

  it("stops the order loop when transactions navigation lands on a checkpoint", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    jest.mocked(extractFromInvoice).mockResolvedValue({
      orderId: "111-1111111-1111111",
      items: [],
    } as never);
    jest.mocked(page.goto).mockImplementation(async (url) => {
      currentUrl = String(url);
      if (String(url).includes("111-1111111-1111111")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=transactions-nav";
      }
      return null;
    });
    extractTransactions.mockResolvedValue([]);

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeTransactions: true,
    });

    expect(jest.mocked(extractFromInvoice)).toHaveBeenCalledTimes(1);
    expect(extractTransactions).not.toHaveBeenCalled();
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(
      "transactions page for order 111-1111111-1111111",
    );
  });

  it("stops the order loop when detail-mode navigation lands on a checkpoint", async (): Promise<void> => {
    mockedExtractOrderHeaders.mockResolvedValueOnce([
      order("111-1111111-1111111", new Date(2025, 4, 2)),
      order("222-2222222-2222222", new Date(2025, 4, 1)),
    ]);
    jest.mocked(page.goto).mockImplementation(async (url) => {
      currentUrl = String(url);
      if (String(url).includes("111-1111111-1111111")) {
        currentUrl =
          "https://www.amazon.com/checkpoint/continue?token=detail-mode";
      }
      return null;
    });
    const extractItems = jest.fn().mockResolvedValue([]);
    Object.assign(plugin, { extractItems });
    const progress = jest.fn();

    const result = await fetchOrders(page, plugin, {
      region: "us",
      year: 2025,
      includeItems: true,
      useInvoice: false,
      onProgress: progress,
    });

    expect(jest.mocked(extractFromInvoice)).not.toHaveBeenCalled();
    expect(extractItems).not.toHaveBeenCalled();
    expect(result.humanVerificationRequired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(
      "detail page for order 111-1111111-1111111",
    );
    const messages = progress.mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => message.includes("Stopped:"))).toBe(true);
    expect(messages.some((message) => message.includes("Complete!"))).toBe(false);
  });
});
