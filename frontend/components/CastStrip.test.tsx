import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CastStrip } from "./CastStrip";

const returnTo = "/list/phim-bo?page=2";

describe("CastStrip", () => {
  test("renders nothing without credits", () => {
    expect(renderToStaticMarkup(<CastStrip cast={[]} directors={[]} returnTo={returnTo} />)).toBe("");
  });

  test("links each person with the page's returnTo, directors first", () => {
    const out = renderToStaticMarkup(
      <CastStrip
        directors={[{ name: "Đạo Diễn", slug: "dao-dien" }]}
        cast={[{ name: "Diễn Viên", slug: "dien-vien", character: "Vai chính", photo: "https://img.test/p.webp" }]}
        returnTo={returnTo}
      />
    );
    const hrefs = [...out.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    expect(hrefs).toEqual([
      `/person/dao-dien?returnTo=${encodeURIComponent(returnTo)}`,
      `/person/dien-vien?returnTo=${encodeURIComponent(returnTo)}`,
    ]);
    expect(out.indexOf("Đạo diễn")).toBeLessThan(out.indexOf("Diễn viên</h3>"));
    expect(out).toContain("Vai chính");
  });

  test("photos are lazy with a fixed size; a missing photo renders no img", () => {
    const out = renderToStaticMarkup(
      <CastStrip cast={[{ name: "A", slug: "a", photo: "https://img.test/a.webp" }, { name: "B", slug: "b" }]} directors={[]} returnTo="" />
    );
    expect(out.match(/<img/g)).toHaveLength(1);
    expect(out).toContain('loading="lazy"');
    expect(out).toContain('width="160"');
    expect(out).toContain('height="240"');
    expect(out).not.toContain("Đạo diễn");
  });

  test("with no returnTo the nav source becomes the category returnTo", () => {
    const out = renderToStaticMarkup(<CastStrip cast={[{ name: "A", slug: "a" }]} directors={[]} returnTo="" navSource="phim-le" />);
    expect(out).toContain(`href="/person/a?returnTo=${encodeURIComponent("/list/phim-le")}"`);
  });
});
