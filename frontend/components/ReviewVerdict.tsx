import type { ReviewSummary } from "@/lib/types";

function Reasons({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <h3 className="text-control font-bold text-white">{title}</h3>
      <ul className="mt-2 space-y-1.5 text-body leading-6 text-silver">
        {items.map((item) => <li key={item}>{item}</li>)}
      </ul>
    </div>
  );
}

// Right below the hero, before the player: it answers whether to press Play. Absent until the worker
// has written a summary for the title; the label is absent when the title has no IMDb or Rotten Tomatoes score.
export function ReviewVerdict({ summary }: { summary?: ReviewSummary | null }) {
  if (!summary) return null;
  return (
    <section className="bf-content-width bf-page-gutter pt-8" aria-labelledby="verdict-heading">
      <h2 id="verdict-heading" className="text-heading font-bold text-white">
        Có nên xem?
        {summary.label ? <span className={(summary.level ?? 0) >= 4 ? "text-luxury-gold" : "text-silver"}>{` ${summary.label}`}</span> : null}
      </h2>
      <p className="mt-3 max-w-[42rem] text-body leading-6 text-white">{summary.why}</p>
      <div className="mt-5 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        <Reasons title="Xem nếu bạn" items={summary.watchIf} />
        <Reasons title="Bỏ qua nếu bạn" items={summary.skipIf} />
        <Reasons title="Nên biết trước" items={summary.knowBefore ? [summary.knowBefore] : []} />
      </div>
    </section>
  );
}
