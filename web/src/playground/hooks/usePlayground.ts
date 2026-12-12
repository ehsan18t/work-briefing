import { isMantineColorScheme, useMantineColorScheme } from "@mantine/core";
import { type ChangeEvent, useState } from "react";
import { states } from "../constants/controls";

export function usePlayground(query: URLSearchParams) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const [width, setWidth] = useState("");
  const [state, setState] = useState(() => {
    const initial = query.get("state");
    return states.find(({ value }) => value === initial)?.value ?? "default";
  });

  function changeTheme(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.currentTarget.value;
    if (isMantineColorScheme(value)) setColorScheme(value);
  }

  function changeState(event: ChangeEvent<HTMLSelectElement>) {
    const state = states.find(({ value }) => value === event.currentTarget.value);
    if (state) setState(state.value);
  }

  function changeWidth(event: ChangeEvent<HTMLSelectElement>) {
    setWidth(event.currentTarget.value);
  }

  return { colorScheme, changeTheme, state, changeState, width, changeWidth };
}
