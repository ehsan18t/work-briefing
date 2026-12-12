import type { CollectionRow } from "../../../design-system/composites/collection/types/Collection";
import type { datasets } from "../constants/datasets";

export type Dataset = (typeof datasets)[number];

export type Draft = Omit<CollectionRow, "id">;
