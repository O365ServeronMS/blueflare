import { afterEach, describe, expect, test, vi } from "vitest";
import { readFrontendFeatures } from "@/lib/features";

afterEach(() => {
  vi.unstubAllEnvs();
});

const KEYS = ["FEATURE_HERO_SLIDER", "FEATURE_SEARCH_SUGGEST", "FEATURE_LOCAL_LIBRARY", "HOME_SECTION_LIMIT", "RAIL_SLIDE_DURATION_MS"];

function clearEnv() {
  for (const key of KEYS) vi.stubEnv(key, undefined);
}

describe("readFrontendFeatures", () => {
  test("every feature is on and limits use their defaults when nothing is set", () => {
    clearEnv();
    expect(readFrontendFeatures()).toEqual({
      heroSlider: true,
      searchSuggest: true,
      localLibrary: true,
      homeSectionLimit: 16,
      railSlideDurationMs: 300,
    });
  });

  test.each(["1", "true", "YES", " on "])("%j turns a flag on", (value) => {
    clearEnv();
    vi.stubEnv("FEATURE_SEARCH_SUGGEST", value);
    expect(readFrontendFeatures().searchSuggest).toBe(true);
  });

  test.each(["0", "false", "off", "", "nope"])("%j turns a flag off", (value) => {
    clearEnv();
    vi.stubEnv("FEATURE_LOCAL_LIBRARY", value);
    expect(readFrontendFeatures().localLibrary).toBe(false);
  });

  test("limits accept positive integers only", () => {
    clearEnv();
    vi.stubEnv("HOME_SECTION_LIMIT", "24");
    vi.stubEnv("RAIL_SLIDE_DURATION_MS", "0");
    expect(readFrontendFeatures()).toMatchObject({ homeSectionLimit: 24, railSlideDurationMs: 300 });
    vi.stubEnv("HOME_SECTION_LIMIT", "2.5");
    vi.stubEnv("RAIL_SLIDE_DURATION_MS", "-5");
    expect(readFrontendFeatures()).toMatchObject({ homeSectionLimit: 16, railSlideDurationMs: 300 });
    vi.stubEnv("HOME_SECTION_LIMIT", "abc");
    expect(readFrontendFeatures().homeSectionLimit).toBe(16);
  });
});
