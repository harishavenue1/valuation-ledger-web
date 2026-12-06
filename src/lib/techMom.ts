// The Tech + Momentum join, shared by its page and the Charts page (2026-12-06): every Sharpe Momentum stock (key sharpeMomentum) joined by symbol to its
// Technical-page row (key chartistRs), plus RS # (the 3M RS rank inside the list, ties sharing their average place) and Mix # (our own blend: the average of
// Mom # and RS #, ranked, ties to the better Mom #). Rows come back in Mom # order.
export function buildTechMom(mom: any, tech: any, owned: Set<string>): any[] {
  const t = new Map<string, any>(((tech?.rows ?? []) as any[]).map((r) => [r.symbol, r]));
  const rows = ((mom?.rows ?? []) as any[]).map((m) => {
    const x = t.get(m.symbol) ?? {};
    return { ...x, ...m, name: m.name || x.name, sector: x.sector || m.industry, mom_rank: m.rank, zone: m.rank <= (mom.target ?? 30) ? "Top 30" : m.rank <= (mom.worst_rank ?? 75) ? "Hold zone" : "Below 75", mine: owned.has(m.symbol), has_tech: !!t.get(m.symbol) };
  });
  const sorted = [...rows].sort((a, b) => (b.rs_3m ?? -1) - (a.rs_3m ?? -1));
  sorted.forEach((r) => {
    if (r.rs_3m == null) { r.rs_rank = sorted.length; return; }
    const same = sorted.filter((o) => o.rs_3m === r.rs_3m);
    r.rs_rank = Math.round((same.reduce((tt, o) => tt + sorted.indexOf(o) + 1, 0) / same.length) * 10) / 10;
  });
  [...rows].sort((a, b) => a.mom_rank + a.rs_rank - (b.mom_rank + b.rs_rank) || a.mom_rank - b.mom_rank).forEach((r, i) => { r.mix_rank = i + 1; });
  return rows.sort((a, b) => a.mom_rank - b.mom_rank);
}
