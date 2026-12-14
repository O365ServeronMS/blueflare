import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ScoreBadges } from "./ScoreBadges";

const html = (movie: Record<string, unknown>, reserveSpace?: boolean) =>
  renderToStaticMarkup(<ScoreBadges movie={movie} reserveSpace={reserveSpace} />);

describe("ScoreBadges", () => {
  test("shows both Rotten Tomatoes percentages with accessible labels", () => {
    const out = html({ tomatometer: 91, audienceScore: 87.6 });
    expect(out).toContain('aria-label="Điểm phê bình Rotten Tomatoes 91 phần trăm"');
    expect(out).toContain("91%");
    expect(out).toContain('aria-label="Điểm khán giả Rotten Tomatoes 88 phần trăm"');
    expect(out).toContain("88%");
  });

  test("fresh (>= 60) and rotten scores use different icon shapes", () => {
    const fresh = html({ tomatometer: 60 });
    const rotten = html({ tomatometer: 59 });
    expect(fresh).toContain('fill="#fa320a"');
    expect(rotten).not.toContain('fill="#fa320a"');
    expect(rotten).toContain("59%");
  });

  test("either score alone renders alone", () => {
    expect(html({ audienceScore: 70 })).not.toContain("phê bình");
    expect(html({ tomatometer: 70 })).not.toContain("khán giả");
  });

  test("no score keeps the row height in the grid, and renders nothing inline", () => {
    expect(html({})).toBe('<span class="bf-score-row" aria-hidden="true"></span>');
    expect(html({}, false)).toBe("");
  });

  test("out-of-range or junk values are treated as missing", () => {
    for (const value of [-1, 101, "abc", null, Number.NaN]) {
      expect(html({ tomatometer: value }, false)).toBe("");
    }
  });
});
