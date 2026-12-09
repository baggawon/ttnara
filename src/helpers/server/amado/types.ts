// Normalized Amado event — the shape every ttnara consumer codes against.
// Built from Amado's public website endpoints in `amadoApi.ts`.
export interface AmadoEvent {
  id: string;
  title: string;
  category: string;
  // ISO datetime when the event resolves / its "moment of truth". Null when the
  // event has no market dates upstream.
  moment_of_truth: string | null;
  thumbnail_url: string | null;
  detail_url: string;
  status: "open" | "closed" | "resolved";
  // Summed traded volume across the event's markets, in AMDC (1 AMDC = 1 USDT).
  // Null when unknown.
  volume_amdc: number | null;
}
