import { useDisclosure } from "@mantine/hooks";
import { type ChangeEvent, type MouseEvent, useRef, useState } from "react";
import type { CollectionProps } from "../types/Collection";

const pageSize = 5;

export function useCollection({ rows, onOpen }: CollectionProps) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [sort, setSort] = useState("title");
  const [requested, setPage] = useState(1);
  const [opened, sheet] = useDisclosure();
  const choices = [...new Set(rows.map((row) => row.category))].sort();
  const active = choices.includes(category) ? category : "";
  const term = query.trim().toLowerCase();
  const matches = rows.filter((row) => (!active || row.category === active) && row.title.toLowerCase().includes(term));
  matches.sort((a, b) => {
    const byName = a.title.localeCompare(b.title);
    if (sort === "title") return byName;
    return (sort === "low" ? a.quantity - b.quantity : b.quantity - a.quantity) || byName;
  });
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const page = Math.min(requested, pages);

  function search(event: ChangeEvent<HTMLInputElement>) {
    setQuery(event.currentTarget.value);
    setPage(1);
  }
  function filter(event: ChangeEvent<HTMLSelectElement>) {
    setCategory(event.currentTarget.value);
    setPage(1);
  }
  function order(event: ChangeEvent<HTMLSelectElement>) {
    setSort(event.currentTarget.value);
    setPage(1);
  }
  function focusSearch() {
    input.current?.focus();
  }
  function clear() {
    setQuery("");
    setCategory("");
    setPage(1);
    focusSearch();
  }
  function show(event: MouseEvent<HTMLButtonElement>) {
    onOpen(event.currentTarget.value);
  }

  return {
    input,
    query,
    search,
    choices,
    active,
    filter,
    sort,
    order,
    clear,
    focusSearch,
    opened,
    sheet,
    show,
    count: matches.length,
    page,
    pages,
    visible: matches.slice((page - 1) * pageSize, page * pageSize),
    previous: () => setPage(page - 1),
    next: () => setPage(page + 1),
  };
}
