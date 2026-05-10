import * as RadixCollapsible from "@radix-ui/react-collapsible";
import React from "react";

interface CollapsibleProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
  children: React.ReactNode;
  className?: string;
  variant?: "normal" | "ghost";
}

function Root({ children, className, variant = "normal", ...props }: CollapsibleProps) {
  return (
    <RadixCollapsible.Root
      data-component="collapsible"
      data-variant={variant}
      className={className}
      {...props}
    >
      {children}
    </RadixCollapsible.Root>
  );
}

function Trigger({ children, className, ...props }: React.ComponentProps<typeof RadixCollapsible.Trigger>) {
  return (
    <RadixCollapsible.Trigger data-slot="collapsible-trigger" className={className} {...props}>
      {children}
    </RadixCollapsible.Trigger>
  );
}

function Content({ children, className, ...props }: React.ComponentProps<typeof RadixCollapsible.Content>) {
  return (
    <RadixCollapsible.Content data-slot="collapsible-content" className={className} {...props}>
      {children}
    </RadixCollapsible.Content>
  );
}

function Arrow({ className }: { className?: string }) {
  return (
    <div data-slot="collapsible-arrow" className={className}>
      <span data-slot="collapsible-arrow-icon">
        {/* Chevron — inline SVG, no icon dependency needed */}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" style={{ display: "block" }}>
          <path d="M2 4L6 8L10 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </div>
  );
}

export const Collapsible = Object.assign(Root, { Trigger, Content, Arrow });
