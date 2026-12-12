import type { states } from "../constants/controls";

export type PreviewState = (typeof states)[number]["value"];
