import type { Page } from "playwright";
import {
  detectBusinessAccount,
  getBusinessBaseOrderHistoryUrl,
  getBusinessOrderListUrl,
  isAllowedAmazonUrl,
  isBusinessTimePageUrl,
  isBusinessUrl,
  isSignInUrl,
  resolveAmazonUrl,
} from "../../../src/amazon/business";
import { getRegionByDomain } from "../../../src/amazon/regions";

describe("Amazon Business helpers", () => {
  it("recognizes sign-in, MFA, CVF, and Business sign-in URLs", () => {
    expect(isSignInUrl("https://www.amazon.com/ap/signin?openid=1")).toBe(true);
    expect(isSignInUrl("https://www.amazon.com/ap/cvf/request")).toBe(true);
    expect(isSignInUrl("https://www.amazon.com/ap/mfa")).toBe(true);
    expect(isSignInUrl("https://www.amazon.com/ab/signin")).toBe(true);
    expect(
      isSignInUrl("https://www.amazon.com/gp/css/order-history"),
    ).toBe(false);
  });

  it("identifies Amazon Business URLs by host, path, ref, and SPA hash", () => {
    expect(isBusinessUrl("https://business.amazon.com/ab/order-history")).toBe(
      true,
    );
    expect(isBusinessUrl("https://www.amazon.com/ab/order-history")).toBe(true);
    expect(isBusinessUrl("https://www.amazon.com/b2b/aba/reports")).toBe(true);
    expect(
      isBusinessUrl(
        "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2026/pagination/1/",
      ),
    ).toBe(true);
    expect(
      isBusinessUrl(
        "https://www.amazon.com/your-orders/orders?timeFilter=year-2026",
      ),
    ).toBe(false);
    expect(isBusinessUrl("not-a-valid-url")).toBe(false);
  });

  it("builds Business hash-routed order list URLs for supported regions", () => {
    expect(getBusinessBaseOrderHistoryUrl("us")).toBe(
      "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders",
    );
    expect(getBusinessOrderListUrl("us", 2026, 1)).toBe(
      "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2026/pagination/1/",
    );
    expect(getBusinessOrderListUrl("uk", 2025, 3)).toBe(
      "https://www.amazon.co.uk/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2025/pagination/3/",
    );
    expect(getBusinessOrderListUrl("us", 2026, 0)).toBe(
      "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2026/pagination/1/",
    );
  });

  it("matches exact Business year/page hash URLs with or without trailing slash", () => {
    expect(
      isBusinessTimePageUrl(
        "https://www.amazon.com/gp/css/order-history?ref_=abn_yadd_ad_your_orders#time/2026/pagination/1/",
        2026,
        1,
      ),
    ).toBe(true);
    expect(
      isBusinessTimePageUrl(
        "https://www.amazon.com/gp/css/order-history#time/2026/pagination/2",
        2026,
        2,
      ),
    ).toBe(true);
    expect(
      isBusinessTimePageUrl(
        "https://www.amazon.com/gp/css/order-history#time/2025/pagination/1/",
        2026,
        1,
      ),
    ).toBe(false);
  });

  it("validates and resolves allowed regional Amazon URLs including business subdomain", () => {
    expect(
      isAllowedAmazonUrl(
        "https://business.amazon.com/gp/css/summary/print.html?orderID=111-1234567-1234567",
        "amazon.com",
      ),
    ).toBe(true);
    expect(
      isAllowedAmazonUrl("https://evil.example.com/order-details", "amazon.com"),
    ).toBe(false);
    expect(
      isAllowedAmazonUrl("http://www.amazon.com/order-details", "amazon.com"),
    ).toBe(false);

    expect(
      resolveAmazonUrl(
        "/your-orders/order-details?orderID=111-1234567-1234567",
        "https://business.amazon.com/gp/css/order-history",
        "amazon.com",
      ),
    ).toBe(
      "https://business.amazon.com/your-orders/order-details?orderID=111-1234567-1234567",
    );
    expect(
      resolveAmazonUrl(
        "https://evil.example.com/phish",
        "https://www.amazon.com/gp/css/order-history",
        "amazon.com",
      ),
    ).toBeUndefined();
  });

  it("resolves regions for business.<domain> hostnames", () => {
    expect(getRegionByDomain("business.amazon.com")?.code).toBe("us");
    expect(getRegionByDomain("BUSINESS.AMAZON.CO.UK")?.code).toBe("uk");
  });

  it("detects Business accounts from DOM selectors or URL", async () => {
    const businessUrlPage = {
      url: () => "https://www.amazon.com/ab/order-history",
    } as unknown as Page;
    await expect(detectBusinessAccount(businessUrlPage)).resolves.toBe(true);

    const domBusinessPage = {
      url: () => "https://www.amazon.com/gp/css/order-history",
      locator: (selector: string) => ({
        count: async () => (selector === ".abnav-accountfor" ? 1 : 0),
      }),
    } as unknown as Page;
    await expect(detectBusinessAccount(domBusinessPage)).resolves.toBe(true);

    const consumerPage = {
      url: () => "https://www.amazon.com/your-orders/orders?timeFilter=year-2026",
      locator: () => ({
        count: async () => 0,
      }),
    } as unknown as Page;
    await expect(detectBusinessAccount(consumerPage)).resolves.toBe(false);
  });
});
