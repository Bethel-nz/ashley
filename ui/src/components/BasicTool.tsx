import React, { useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";

export interface BasicToolProps {
  icon?: string;
  title: string;
  subtitle?: string;
  args?: string[];
  status?: "pending" | "running" | "success" | "error";
  children?: React.ReactNode;
  defaultOpen?: boolean;
}

export function BasicTool({
  title,
  subtitle,
  args = [],
  status,
  children,
  defaultOpen = false,
}: BasicToolProps) {
  const [open, setOpen] = useState(defaultOpen);
  const pending = status === "pending" || status === "running";

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="tool-collapsible"
      data-component="collapsible"
    >
      <Collapsible.Trigger asChild>
        <div data-component="tool-trigger" data-clickable={!!children && !pending ? "true" : undefined}>
          <div data-slot="basic-tool-tool-trigger-content">
            <div data-slot="basic-tool-tool-info">
              <div data-slot="basic-tool-tool-info-structured">
                <div data-slot="basic-tool-tool-info-main">
                  <span data-slot="basic-tool-tool-title">{title}</span>
                  {subtitle && (
                    <span data-slot="basic-tool-tool-subtitle">{subtitle}</span>
                  )}
                  {args.map((arg, i) => (
                    <span key={i} data-slot="basic-tool-tool-arg">
                      {arg}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </div>
          {children && !pending && (
            <div style={{ marginLeft: "auto", transition: "transform 150ms", transform: open ? "rotate(0deg)" : "rotate(-90deg)" }}>
              <svg width="12" height="12" viewBox="0 0 15 15" fill="none" stroke="currentColor">
                <path d="M3.5 5.5L7.5 9.5L11.5 5.5" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
          )}
        </div>
      </Collapsible.Trigger>

      {children && (
        <Collapsible.Content data-slot="collapsible-content">
          {children}
        </Collapsible.Content>
      )}
    </Collapsible.Root>
  );
}
