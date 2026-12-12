import { isMantineColorScheme, useMantineColorScheme } from "@mantine/core";
import { type ChangeEvent, useState } from "react";
import { states } from "../constants/controls";
import { examples } from "../constants/examples";

export function usePlayground(query: URLSearchParams) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const [width, setWidth] = useState("");
  const [example, setExample] = useState(
    () => examples.find(({ value }) => value === query.get("example")) ?? examples[0],
  );
  const [state, setState] = useState(() => {
    const initial = query.get("state");
    return states.find(({ value }) => value === initial)?.value ?? "default";
  });
  const url = `?preview&example=${example.value}&state=${state}`;

  function changeTheme(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.currentTarget.value;
    if (isMantineColorScheme(value)) setColorScheme(value);
  }

  function changeState(event: ChangeEvent<HTMLSelectElement>) {
    const next = states.find(({ value }) => value === event.currentTarget.value);
    if (next) setState(next.value);
  }

  function changeExample(event: ChangeEvent<HTMLSelectElement>) {
    const next = examples.find(({ value }) => value === event.currentTarget.value);
    if (next) setExample(next);
  }

  function changeWidth(event: ChangeEvent<HTMLSelectElement>) {
    setWidth(event.currentTarget.value);
  }

  return { colorScheme, changeTheme, state, changeState, width, changeWidth, example, changeExample, url };
}
