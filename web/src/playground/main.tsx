import "@mantine/core/styles.layer.css";
import "@mantine/dates/styles.layer.css";
import "../design-system/tailwind.css";
import "../design-system/base.css";

import { localStorageColorSchemeManager, MantineProvider } from "@mantine/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { cssVariablesResolver, theme } from "../design-system/theme";
import { Playground } from "./Playground";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <MantineProvider
        theme={theme}
        cssVariablesResolver={cssVariablesResolver}
        colorSchemeManager={localStorageColorSchemeManager({ key: "wb-playground-scheme" })}
        defaultColorScheme="auto"
      >
        <Playground query={new URLSearchParams(window.location.search)} />
      </MantineProvider>
    </StrictMode>,
  );
}
