import { QueryClientProvider } from "@tanstack/react-query";
import { RouterContextProvider, RouterProvider } from "@tanstack/react-router";
import { router } from "../router";
import { useWorkspaceClient } from "./hooks/useWorkspaceClient";
import { SignIn } from "./SignIn";

export function WorkspaceSession() {
  const { queryClient, signedOut } = useWorkspaceClient();
  if (signedOut)
    return (
      <RouterContextProvider router={router}>
        <SignIn />
      </RouterContextProvider>
    );
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
