import { AppError } from "groovectl/core";
import { describe, expect, it, vi } from "vitest";

import { WorkersMarketplaceOffersReader } from "../src/discogs/offers.js";

function renderSamplePage(options: {
  releaseId: number;
  start: number;
  end: number;
  total: number;
  rows: Array<{
    id: number;
    price: string;
    currency: string;
    condition: string;
    sleeveCondition?: string;
    shipsFrom: string;
    seller: string;
    rating: string;
    feedbackCount: number;
    shippingText?: string;
    unavailable?: boolean;
    comments?: string;
  }>;
}): string {
  const rowsHtml = options.rows
    .map(
      (row) => `
      <tr data-release-id="${String(options.releaseId)}">
        <td class="item_description">
          <a class="item_description_title" href="/sell/item/${String(row.id)}">Traffic - Mr. Fantasy</a>
          <p class="hide_mobile">${row.comments ?? "Clean Porky UK pressing"}</p>
          <p class="item_condition">
            <span class="mplabel">Media:</span>
            ${row.condition}
            ${row.sleeveCondition ? `<span class="item_sleeve_condition">${row.sleeveCondition}</span>` : ""}
          </p>
        </td>
        <td class="seller_info">
          <ul>
            <li><a href="/seller/${row.seller}">${row.seller}</a></li>
            <li><strong>${row.rating}%</strong> <a href="/sell/seller_feedback/${row.seller}">${String(row.feedbackCount)} ratings</a></li>
            <li>Ships From: ${row.shipsFrom}</li>
          </ul>
        </td>
        <td class="item_price">
          <span class="price" data-pricevalue="${row.price}" data-currency="${row.currency}">${row.currency} ${row.price}</span>
          ${row.shippingText ? `<span class="item_shipping">${row.shippingText}</span>` : ""}
        </td>
        <td class="item_add_to_cart">
          ${row.unavailable ? "Unavailable in United States" : "Add to Cart"}
        </td>
      </tr>`,
    )
    .join("\n");

  return `
    <div id="pjax_container">
      <a href="/release/${String(options.releaseId)}">Release</a>
      <strong class="pagination_total">${String(options.start)} – ${String(options.end)} of ${String(options.total)}</strong>
      <table><tbody>${rowsHtml}</tbody></table>
    </div>
  `;
}

describe("WorkersMarketplaceOffersReader", () => {
  it("parses PJAX offers with groovectl/core, filters cleanly, and never sends tokens/redirects", async () => {
    const html = renderSamplePage({
      releaseId: 1930553,
      start: 1,
      end: 3,
      total: 3,
      rows: [
        {
          id: 1001,
          price: "49.99",
          currency: "GBP",
          condition: "Near Mint (NM or M-)",
          sleeveCondition: "Very Good Plus (VG+)",
          shipsFrom: "United Kingdom",
          seller: "uk_wax",
          rating: "100.0",
          feedbackCount: 512,
          shippingText: "+ £4.50 shipping",
        },
        {
          id: 1002,
          price: "35.00",
          currency: "GBP",
          condition: "Very Good (VG)",
          sleeveCondition: "Very Good (VG)",
          shipsFrom: "United Kingdom",
          seller: "budget_shop",
          rating: "98.5",
          feedbackCount: 120,
        },
        {
          id: 1003,
          price: "42.00",
          currency: "GBP",
          condition: "Near Mint (NM or M-)",
          sleeveCondition: "Near Mint (NM or M-)",
          shipsFrom: "United Kingdom",
          seller: "blocked_region",
          rating: "99.9",
          feedbackCount: 300,
          unavailable: true,
        },
      ],
    });

    const mockFetch = vi.fn<typeof fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.origin).toBe("https://www.discogs.com");
      expect(url.pathname).toBe("/sell/release/1930553");
      expect(url.searchParams.get("ships_from")).toBe("United Kingdom");
      expect(url.searchParams.get("_pjax")).toBe("#pjax_container");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("cookie")).toBeNull();
      expect(headers.get("x-pjax")).toBe("true");
      return Promise.resolve(
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    });

    const reader = new WorkersMarketplaceOffersReader({ fetch: mockFetch });
    const result = await reader.list(1930553, {
      shipsFrom: "United Kingdom",
      currency: "GBP",
      minMedia: "VG+",
      maxPrice: 60,
      minSellerRating: 99,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.meta.source).toBe("website_best_effort");
    expect(result.meta.apiVerified).toBe(false);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.id).toBe(1001);
    expect(result.items[0]?.seller.username).toBe("uk_wax");
    expect(result.pagination).toEqual({
      page: 1,
      perPage: 25,
      pagesFetched: 1,
      returned: 1,
      totalOffers: 3,
      hasMore: false,
      truncated: false,
    });
  });

  it("stops immediately with GROOVECTL_MARKETPLACE_WEB_BLOCKED on HTTP 403 without retrying", async () => {
    const mockFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response("Forbidden", {
          status: 403,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    const reader = new WorkersMarketplaceOffersReader({ fetch: mockFetch });
    await expect(reader.list(1930553)).rejects.toMatchObject({
      code: "GROOVECTL_MARKETPLACE_WEB_BLOCKED",
      kind: "forbidden",
      httpStatus: 403,
    } satisfies Partial<AppError>);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("validates conflicting pagination and maxPrice without currency", async () => {
    const reader = new WorkersMarketplaceOffersReader({ fetch: vi.fn() });
    await expect(reader.list(1930553, { maxPrice: 50 })).rejects.toMatchObject({
      code: "GROOVECTL_CURRENCY_REQUIRED",
    });
    await expect(
      reader.list(1930553, { all: true, page: 2 }),
    ).rejects.toMatchObject({
      code: "GROOVECTL_CONFLICTING_PAGINATION",
    });
  });

  it("does not misreport hasMore/truncated when limit matches the final filtered offer on the last page", async () => {
    const html = renderSamplePage({
      releaseId: 1930553,
      start: 1,
      end: 3,
      total: 3,
      rows: [
        {
          id: 2001,
          price: "49.99",
          currency: "GBP",
          condition: "Near Mint (NM or M-)",
          shipsFrom: "United Kingdom",
          seller: "uk_wax",
          rating: "100.0",
          feedbackCount: 512,
        },
        {
          id: 2002,
          price: "35.00",
          currency: "GBP",
          condition: "Very Good (VG)",
          shipsFrom: "United Kingdom",
          seller: "low_grade",
          rating: "99.0",
          feedbackCount: 50,
        },
        {
          id: 2003,
          price: "40.00",
          currency: "GBP",
          condition: "Good (G)",
          shipsFrom: "United Kingdom",
          seller: "lower_grade",
          rating: "99.0",
          feedbackCount: 20,
        },
      ],
    });

    const mockFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );

    const reader = new WorkersMarketplaceOffersReader({ fetch: mockFetch });
    const result = await reader.list(1930553, {
      minMedia: "NM",
      limit: 1,
    });

    expect(result.items).toHaveLength(1);
    expect(result.pagination.hasMore).toBe(false);
    expect(result.pagination.truncated).toBe(false);
  });

  it("treats empty or whitespace shipsFrom as unset and trims padded country names", async () => {
    const html = renderSamplePage({
      releaseId: 1930553,
      start: 1,
      end: 1,
      total: 1,
      rows: [
        {
          id: 3001,
          price: "40.00",
          currency: "GBP",
          condition: "Near Mint (NM or M-)",
          shipsFrom: "United Kingdom",
          seller: "uk_wax",
          rating: "100.0",
          feedbackCount: 512,
        },
      ],
    });
    const mockFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );
    const reader = new WorkersMarketplaceOffersReader({ fetch: mockFetch });

    const urlOf = (callIndex: number): URL => {
      const input = mockFetch.mock.calls[callIndex]?.[0];
      if (input instanceof URL) return input;
      if (input instanceof Request) return new URL(input.url);
      return new URL(input ?? "");
    };

    const blankRes = await reader.list(1930553, { shipsFrom: "   " });
    expect(blankRes.items).toHaveLength(1);
    expect(urlOf(0).searchParams.has("ships_from")).toBe(false);

    const paddedRes = await reader.list(1930553, {
      shipsFrom: "  United Kingdom  ",
    });
    expect(paddedRes.items).toHaveLength(1);
    expect(urlOf(1).searchParams.get("ships_from")).toBe("United Kingdom");
  });
});
