import { isValidElement } from "react";
import { describe, expect, test } from "vitest";
import { RecommendationRail } from "./RecommendationRail";
import { SectionRow } from "./SectionRow";
import type { MovieCard } from "@/lib/types";

const returnTo = "/list/phim-bo?page=2";

function cards(count: number): MovieCard[] {
  return Array.from({ length: count }, (_, index) => ({ name: `Phim ${index}`, slug: `phim-${index}` }) as MovieCard);
}

describe("RecommendationRail", () => {
  test("a rejected promise renders nothing", async () => {
    expect(await RecommendationRail({ items: Promise.reject(new Error("down")), returnTo })).toBeNull();
  });

  test("an empty list renders nothing", async () => {
    expect(await RecommendationRail({ items: Promise.resolve([]), returnTo })).toBeNull();
  });

  test("items become one SectionRow of at most 16 cards with the page's returnTo", async () => {
    const out = await RecommendationRail({ items: Promise.resolve(cards(20)), returnTo });
    expect(isValidElement(out)).toBe(true);
    if (!isValidElement(out)) return;
    const rowProps = out.props as { title: string; items: { slug: string }[]; returnTo: string };
    expect(out.type).toBe(SectionRow);
    expect(rowProps.title).toBe("Có thể bạn cũng thích");
    expect(rowProps.items).toHaveLength(16);
    expect(rowProps.items[0].slug).toBe("phim-0");
    expect(rowProps.returnTo).toBe(returnTo);
  });
});
