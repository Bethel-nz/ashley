import * as RadixDialog from "@radix-ui/react-dialog";
import React from "react";

interface DialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  size?: "normal" | "large" | "x-large";
  fit?: boolean;
  transition?: boolean;
}

export function Dialog({ open, onOpenChange, title, description, children, size = "normal", fit, transition }: DialogProps) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay data-component="dialog-overlay" />
        <div
          data-component="dialog"
          data-size={size}
          data-fit={fit ? true : undefined}
          data-transition={transition ? true : undefined}
        >
          <div data-slot="dialog-container">
            <RadixDialog.Content data-slot="dialog-content">
              {(title) && (
                <div data-slot="dialog-header">
                  {title && (
                    <RadixDialog.Title data-slot="dialog-title">{title}</RadixDialog.Title>
                  )}
                  <RadixDialog.Close asChild>
                    <button data-slot="dialog-close-button" aria-label="Close" style={{ background: "none", cursor: "pointer", color: "var(--text-weak)", lineHeight: 1 }}>
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                        <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                      </svg>
                    </button>
                  </RadixDialog.Close>
                </div>
              )}
              {description && (
                <RadixDialog.Description data-slot="dialog-description">
                  {description}
                </RadixDialog.Description>
              )}
              <div data-slot="dialog-body">{children}</div>
            </RadixDialog.Content>
          </div>
        </div>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

// Re-export Trigger so callers can wrap their own element
export const DialogTrigger = RadixDialog.Trigger;
