import { usePaseo } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Option } from "./ui";

const PROJECT = "project:";

function useWorkspaceList() {
  const paseo = usePaseo();
  return useQuery({ queryKey: ["capsule-workspaces"], queryFn: () => paseo.workspaces.list(), staleTime: 5_000 });
}

export function useWorkspaceOptions(): Option[] {
  return (useWorkspaceList().data?.entries ?? []).filter((w) => !w.archivingAt).map((w) => ({ id: w.id, label: [w.projectDisplayName, w.title ?? w.name].filter(Boolean).join(" · "), detail: w.workspaceDirectory }));
}

/** The workspaces, and after them the projects that have none yet: picking one of those opens a workspace for it. */
export function useWorkspaceChoice(onWorkspace: (id: string) => void) {
  const paseo = usePaseo(), queries = useQueryClient();
  const workspaces = useWorkspaceOptions(), list = useWorkspaceList();
  const projects = useQuery({ queryKey: ["capsule-projects"], queryFn: () => paseo.projects.list(), staleTime: 5_000 });
  const open = useMutation({
    mutationFn: async (cwd: string) => (await paseo.workspaces.open({ cwd })).id,
    onSuccess: async (id) => { await queries.invalidateQueries({ queryKey: ["capsule-workspaces"] }); onWorkspace(id); },
  });
  const used = new Set((list.data?.entries ?? []).filter((w) => !w.archivingAt).map((w) => w.projectId));
  const bare: Option[] = (list.data ? projects.data?.projects ?? [] : []).flatMap((p) => (!p.projectRootPath || used.has(p.projectId) ? []
    : [{ id: `${PROJECT}${p.projectRootPath}`, label: `${p.projectDisplayName ?? p.projectRootPath} · no workspace yet`, detail: p.projectRootPath }]));
  return {
    workspaces, options: [...workspaces, ...bare], opening: open.isPending, error: open.error,
    loading: list.isLoading || projects.isLoading,
    /** A list that could not be read and has nothing to show: not the same as an empty one. */
    failed: !list.data && list.error ? { what: "workspaces", error: list.error } : !projects.data && projects.error ? { what: "projects", error: projects.error } : null,
    retry: () => { void list.refetch(); void projects.refetch(); },
    pick: (id: string) => (id.startsWith(PROJECT) ? open.mutate(id.slice(PROJECT.length)) : onWorkspace(id)),
  };
}
