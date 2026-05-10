import React from "react";

export function TextShimmer({ text, active = false, className = "" }: { text: string; active?: boolean; className?: string }) {
  return (
    <span 
      data-component="text-shimmer" 
      data-active={active ? "true" : undefined}
      className={className}
    >
      {text}
    </span>
  );
}
