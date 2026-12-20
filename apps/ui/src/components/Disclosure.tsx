import type { ReactNode } from "react";

interface DisclosureProps {
  summary: string;
  detail?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

export function Disclosure({
  summary,
  detail,
  open,
  onOpenChange,
  children,
}: DisclosureProps) {
  return (
    <details className="disclosure" open={open}>
      <summary
        className="disclosure__summary"
        onClick={(event) => {
          event.preventDefault();
          onOpenChange(!open);
        }}
      >
        <span className="disclosure__label">{summary}</span>
        {detail !== undefined ? (
          <span className="disclosure__detail">{detail}</span>
        ) : null}
      </summary>
      <div className="disclosure__body">{children}</div>
    </details>
  );
}
