import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { router } from "../router";
import { useWorkspaceClient } from "./hooks/useWorkspaceClient";

export function WorkspaceSession() {
  const queryClient = useWorkspaceClient();
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} context={{ queryClient }} />
    </QueryClientProvider>
  );
}
