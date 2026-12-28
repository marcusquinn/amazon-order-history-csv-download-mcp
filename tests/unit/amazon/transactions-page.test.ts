import type { Page } from "playwright";
import { AmazonCheckpointError } from "../../../src/amazon/checkpoint";
import { extractTransactionsFromPage } from "../../../src/amazon/extractors/transactions-page";

function makeMockPage(
  onEvaluate?: (setUrl: (url: string) => void) => void,
): { page: Page; getUrl: () => string } {
  let currentUrl = "about:blank";
  const locator = {
    all: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    evaluate: jest.fn().mockResolvedValue(""),
    first: jest.fn(),
    last: jest.fn(),
    textContent: jest.fn().mockResolvedValue(""),
  };
  locator.first.mockReturnValue(locator);
  locator.last.mockReturnValue(locator);

  const page = {
    evaluate: jest.fn(async () => {
      onEvaluate?.((nextUrl) => {
        currentUrl = nextUrl;
      });
      return [];
    }),
    goto: jest.fn(async (url: string) => {
      currentUrl = url;
      return null;
    }),
    locator: jest.fn(() => locator),
    url: jest.fn(() => currentUrl),
    waitForSelector: jest.fn().mockResolvedValue(null),
    waitForTimeout: jest.fn().mockResolvedValue(undefined),
  } as unknown as Page;

  return { page, getUrl: () => currentUrl };
}

describe("extractTransactionsFromPage checkpoint handling", () => {
  it("rejects a checkpoint redirect that lands during transaction extraction", async () => {
    const { page } = makeMockPage((setUrl) => {
      setUrl("https://www.amazon.com/checkpoint/continue?token=mid-extract");
    });

    await expect(
      extractTransactionsFromPage(page, "us", { maxScrolls: 1 }),
    ).rejects.toBeInstanceOf(AmazonCheckpointError);
  });

  it("preserves a valid empty result when no checkpoint redirect occurs", async () => {
    const { page, getUrl } = makeMockPage();

    await expect(
      extractTransactionsFromPage(page, "us", { maxScrolls: 1 }),
    ).resolves.toEqual([]);
    expect(getUrl()).toContain("/cpe/yourpayments/transactions");
  });
});
