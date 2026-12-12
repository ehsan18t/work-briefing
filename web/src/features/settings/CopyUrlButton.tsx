import { Button, CopyButton } from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";

export function CopyUrlButton({ url }: { url: string }) {
  return (
    <CopyButton value={url}>
      {({ copied, copy }) => (
        <Button
          leftSection={copied ? <IconCheck aria-hidden /> : <IconCopy aria-hidden />}
          variant="light"
          color={copied ? "success" : "accent"}
          onClick={copy}
        >
          {copied ? "Copied" : "Copy URL"}
        </Button>
      )}
    </CopyButton>
  );
}
