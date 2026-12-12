export interface PaletteProps {
  opened: boolean;
  onClose: () => void;
  onOpenContext: (query: string) => void;
}
