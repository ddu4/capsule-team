import type { PluginClientContext } from "@getpaseo/plugin/client";
import { addMessages } from "./client/message-view";
import { TeamScreen, TeamSidebarItem } from "./client/screen";
import { SCREEN } from "./shared/team";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN, title: "Team", Component: TeamScreen });
  client.addSidebarHeaderItem({ id: SCREEN, title: "Team", Component: TeamSidebarItem });
  client.addCommandCenterItem({ id: "open-team", title: "Open team", icon: "UsersRound", keywords: ["capsule", "seats", "roster"], context: "global", onSelect: ({ openScreen }) => openScreen({ screenId: SCREEN }) });
  client.addCommandCenterItem({ id: "new-team", title: "New team in this workspace", icon: "UserRoundPlus", keywords: ["capsule", "create", "seats"], context: "workspace",
    onSelect: ({ openScreen, workspace }) => openScreen({ screenId: SCREEN, params: { workspaceId: workspace.id } }) });
  addMessages(client);
  return () => {};
}
