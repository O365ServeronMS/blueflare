import { SectionRow } from "@/components/SectionRow";
import { toCardViews } from "@/lib/catalog";
import type { MovieCard } from "@/lib/types";

// The page starts `items` before it awaits the movie, so both API calls overlap.
// A failed or empty rail must never cost the visitor the detail page.
export async function RecommendationRail({ items, returnTo }: { items: Promise<MovieCard[]>; returnTo: string }) {
  let cards: MovieCard[] = [];
  try {
    cards = await items;
  } catch {
    return null;
  }
  if (!cards.length) return null;
  // SectionRow shows at most 16 (its default itemLimit) and only the display fields.
  return <SectionRow title="Có thể bạn cũng thích" items={toCardViews(cards, 16)} returnTo={returnTo} />;
}
