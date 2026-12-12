import "@mantine/core/styles.css";
import "@mantine/dates/styles.css";
import "@mantine/notifications/styles.css";
import "./styles.css";

import { localStorageColorSchemeManager, MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { ApiError, watchAccount } from "./api";
import { ScopeContext, useScopePreference } from "./presentation";
import { router } from "./router";
import { cssVariablesResolver, theme } from "./theme";

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
      },
    },
  });

function WorkspaceSession() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} context={{ queryClient }} />
    </QueryClientProvider>
  );
}

function App() {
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

watchAccount();

const colorSchemeManager = localStorageColorSchemeManager({ key: "wb-color-scheme" });

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <MantineProvider
        theme={theme}
        cssVariablesResolver={cssVariablesResolver}
        colorSchemeManager={colorSchemeManager}
        defaultColorScheme="auto"
      >
        <App />
      </MantineProvider>
    </StrictMode>,
  );
}
