import { ScopeContext, useScopePreference } from "./hooks/presentation";
import { WorkspaceSession } from "./WorkspaceSession";

export function App() {
  const mode = useScopePreference();
  // Drop the old DOM (including portals, draft inputs and observers) in one commit.
  // Late responses and mutation callbacks keep their old client; entering AND
  // leaving a presentation start with fresh workspace data.
  return (
    <ScopeContext.Provider value={mode}>
      <WorkspaceSession key={mode === "work" ? "work" : "normal"} />
    </ScopeContext.Provider>
  );
}
