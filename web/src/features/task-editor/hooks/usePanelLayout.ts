import { useMediaQuery } from "@mantine/hooks";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

export function usePanelLayout(onClose: () => void, editing: boolean) {
  const wide = useMediaQuery("(min-width: 78em)", undefined, { getInitialValueInEffect: false });
  const listPage = useRouterState({
    select: ({ location }) => location.pathname === "/" || location.pathname === "/tasks",
  });
  const inline = wide && listPage;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (inline && !editing) heading.current?.focus({ preventScroll: true });
  }, [inline, editing]);
  useEffect(() => {
    if (!inline || editing) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[role="dialog"], [aria-expanded="true"][aria-haspopup]')
      )
        onClose();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [inline, editing, onClose]);
  return { inline, heading };
}
