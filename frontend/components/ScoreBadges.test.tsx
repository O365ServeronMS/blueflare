import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ScoreBadges, ScoreIconSprite } from "./ScoreBadges";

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
    expect(fresh).toContain('href="#bf-score-fresh"');
    expect(rotten).toContain('href="#bf-score-rotten"');
    expect(rotten).not.toContain("bf-score-fresh");
    expect(rotten).toContain("59%");
    expect(html({ audienceScore: 70 })).toContain('href="#bf-score-popcorn"');
  });

  test("badges reference the sprite instead of repeating the paths", () => {
    const out = html({ tomatometer: 91, audienceScore: 88 });
    expect(out).not.toContain("<path");
    expect(out.match(/<svg viewBox="0 0 24 24" class="bf-score-icon" aria-hidden="true"><use href="#bf-score-[a-z]+"><\/use><\/svg>/g)).toHaveLength(2);
  });

  test("the sprite defines every referenced shape once, out of flow and hidden", () => {
    const sprite = renderToStaticMarkup(<ScoreIconSprite />);
    for (const id of ["bf-score-rotten", "bf-score-fresh", "bf-score-popcorn"]) {
      expect(sprite.split(`id="${id}"`)).toHaveLength(2);
    }
    // The fresh tomato is the red one; the rotten splat has no red body.
    expect(sprite).toMatch(/id="bf-score-fresh"><circle cx="12" cy="13.6" r="8.1" fill="#fa320a"/);
    expect(sprite).toMatch(/^<svg aria-hidden="true" focusable="false" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden">/);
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
