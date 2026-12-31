import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

type Row = {
  id: string;
  kind: "announcement" | "maintenance";
  title_en: string;
  title_ar: string;
  body_en: string;
  body_ar: string;
  severity: string;
  requires_ack: boolean;
};
type Client = {
  rpc(name: string, args: Record<string, string>): PromiseLike<{ data: unknown; error: unknown }>;
};

export function useScopedAnnouncements(product: "portal" | "fieldops", scopeKey: string, client: () => Client) {
  const cache = useQueryClient();
  const queryKey = ["active-announcements", product, scopeKey];
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const { data, error } = await client().rpc("ui_active_announcements_v1", { p_product: product });
      if (error) throw error;
      return Array.isArray(data) ? (data as Row[]) : [];
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  const ack = useMutation({
    mutationFn: async ({ id, kind }: Row) => {
      const { error } = await client().rpc("ui_announcement_acknowledge_v1", { p_id: id, p_kind: kind });
      if (error) throw error;
    },
    onSuccess: () => cache.invalidateQueries({ queryKey }),
  });
  return { rows: query.isError ? [] : query.data, ack };
}
