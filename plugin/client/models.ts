import { usePaseo } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { catalogOf, claudeSignedOut, claudeVersion, type Models } from "./providers.ts";

export type { Models };

export function useModels() {
  const paseo = usePaseo();
  return useQuery({
    queryKey: ["capsule-models"], staleTime: 60_000,
    queryFn: async (): Promise<Models> => {
      // A provider that stays loading must not keep the others' models back.
      const snapshot = await paseo.providers.waitForReady({ timeoutMs: 30_000 }).catch(() => paseo.providers.snapshot());
      return catalogOf(snapshot.entries);
    },
  });
}

/** Asked only where a Claude model is shown: Paseo runs Claude Code to find out. */
export function useClaude(wanted: boolean): { version?: string | null; signedOut?: boolean } {
  const paseo = usePaseo();
  return useQuery({
    queryKey: ["capsule-claude"], staleTime: 30_000, enabled: wanted, retry: false,
    // Signed out, it looks again, so that the warning goes once the user has signed in.
    refetchInterval: (query) => (query.state.data?.signedOut ? 10_000 : false),
    queryFn: async () => {
      const { diagnostic } = await paseo.providers.diagnostic("claude");
      return { version: claudeVersion(diagnostic), signedOut: claudeSignedOut(diagnostic) };
    },
  }).data ?? {};
}

/** Has Paseo ask its providers again, after the user has installed or signed in to one. */
export function useCheckAgain() {
  const paseo = usePaseo(), models = useModels();
  return useMutation({ mutationFn: async () => { await paseo.providers.refresh(); await models.refetch(); } });
}
