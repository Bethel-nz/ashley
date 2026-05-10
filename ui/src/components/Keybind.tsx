import React from "react";

export function Keybind({ children }: { children: React.ReactNode }) {
  return (
    <span data-component="keybind">
      {children}
    </span>
  );
}
