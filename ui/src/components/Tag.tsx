import React from "react";

export function Tag({ children, className = "" }: { children: React.ReactNode, className?: string }) {
  return (
    <span data-component="tag" className={className}>
      {children}
    </span>
  );
}
