import { AppWindowIcon, ArrowRightIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { Row, RowGroup } from "@/app/ui/Row";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { previewAddress, type PageLink } from "@/domain/page-link";
import type { PreviewServer } from "@/runtime/api-types";

/** What runs on the computer, to open without knowing its port; or an address, for what was not found. */
export function PreviewStart({ servers, onOpen }: { servers: readonly PreviewServer[]; onOpen: (page: PageLink) => void }): JSX.Element {
  const [address, setAddress] = useState("");
  const [refused, setRefused] = useState(false);
  return (
    <div className="dark flex min-h-0 flex-1 flex-col justify-end gap-6 overflow-y-auto px-4 pb-4 text-foreground" data-testid="preview-start">
      {servers.length ? (
        <RowGroup title="Running now">
          {servers.map(({ port, title, program }) => (
            <Row
              key={port}
              testId="preview-server"
              leading={<AppWindowIcon />}
              title={title ?? `localhost:${port}`}
              subtitle={[title && `localhost:${port}`, program].filter(Boolean).join(" · ") || undefined}
              chevron
              onClick={() => onOpen({ kind: "port", port, path: "/", label: `localhost:${port}` })}
            />
          ))}
        </RowGroup>
      ) : <p className="text-center text-ui text-tertiary">No dev server is running</p>}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const page = previewAddress(address);
          if (page) onOpen(page);
          else setRefused(true);
        }}
      >
        <Input
          type="text"
          inputMode="url"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          value={address}
          onChange={(event) => { setAddress(event.target.value); setRefused(false); }}
          placeholder="Port or address"
          aria-label="Port or address on your computer"
          aria-invalid={refused}
          data-testid="preview-address"
          className="min-w-0 flex-1"
        />
        <Button type="submit" variant="primary" size="icon" aria-label="Open" disabled={!address.trim()} data-testid="preview-open">
          <ArrowRightIcon aria-hidden />
        </Button>
      </form>
    </div>
  );
}
