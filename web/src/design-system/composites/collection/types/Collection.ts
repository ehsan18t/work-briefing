export interface CollectionRow {
  id: string;
  title: string;
  category: string;
  quantity: number;
}

export interface CollectionProps {
  rows: readonly CollectionRow[];
  label: string;
  categoryLabel: string;
  quantityLabel: string;
  onOpen: (id: string) => void;
}
