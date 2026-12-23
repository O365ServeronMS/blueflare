import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewVerdict } from "./ReviewVerdict";
import { normalizeReviewSummary } from "@/lib/catalog";

const raw = {
  level: 4, label: "Đáng xem", why: "Đối thoại sắc, diễn xuất chắc tay.",
  watchIf: ["thích hài đen", "mê đối thoại"], skipIf: ["cần nhịp nhanh"], knowBefore: "Mở đầu chậm."
};

describe("normalizeReviewSummary", () => {
  test("keeps a complete summary as it is", () => {
    expect(normalizeReviewSummary(raw)).toEqual(raw);
  });
  test("null without a reason or anything to list; unusable parts are dropped", () => {
    for (const value of [undefined, null, "x", {}, { ...raw, why: " " }]) expect(normalizeReviewSummary(value)).toBeNull();
    expect(normalizeReviewSummary({ why: " Hay. ", level: 9, label: "?", watchIf: ["a", "", 3], skipIf: "x", knowBefore: "" }))
      .toEqual({ level: null, label: null, why: "Hay.", watchIf: ["a"], skipIf: [], knowBefore: null });
  });
});

describe("ReviewVerdict", () => {
  test("renders nothing without a summary", () => {
    expect(renderToStaticMarkup(<ReviewVerdict summary={null} />)).toBe("");
  });
  test("label, reason and the three lists, as text", () => {
    const html = renderToStaticMarkup(<ReviewVerdict summary={{ ...raw, why: "<b>x</b>" }} />);
    expect(html).toContain("Có nên xem?");
    expect(html).toContain("Đáng xem");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    for (const text of ["Xem nếu bạn", "thích hài đen", "Bỏ qua nếu bạn", "cần nhịp nhanh", "Nên biết trước", "Mở đầu chậm."]) expect(html).toContain(text);
    expect(html).not.toMatch(/TMDB|review/i);
  });
  test("no label without a level, no heading over an empty list, no gold for a weak verdict", () => {
    const html = renderToStaticMarkup(<ReviewVerdict summary={{ ...raw, level: null, label: null, skipIf: [], knowBefore: null }} />);
    expect(html).not.toContain("Đáng xem");
    expect(html).not.toContain("Bỏ qua nếu bạn");
    expect(html).not.toContain("Nên biết trước");
    expect(renderToStaticMarkup(<ReviewVerdict summary={{ ...raw, level: 2, label: "Cân nhắc kỹ" }} />)).not.toContain("text-luxury-gold");
  });
});
