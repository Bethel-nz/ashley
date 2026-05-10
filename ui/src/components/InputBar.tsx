import React, { useRef, useCallback } from "react";
import { Spinner } from "./Spinner";
import { Keybind } from "./Keybind";

interface InputBarProps {
  onSend:    (message: string) => void;
  disabled?: boolean;
}

export function InputBar({ onSend, disabled = false }: InputBarProps) {
  const ref = useRef<HTMLTextAreaElement>(null);

  const autoGrow = () => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  };

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const ta    = e.currentTarget;
        const value = ta.value.trim();
        if (value && !disabled) {
          onSend(value);
          ta.value      = "";
          ta.style.height = "auto";
        }
      }
    },
    [onSend, disabled],
  );

  return (
    <div className="input-bar">
      <span className="input-bar__prompt">›</span>
      <textarea
        ref={ref}
        className="input-bar__textarea"
        placeholder={disabled ? "ashley is thinking…" : "message ashley"}
        disabled={disabled}
        rows={1}
        onKeyDown={handleKeyDown}
        onInput={autoGrow}
        autoFocus
      />
      <div className="input-bar__right">
        {disabled ? (
          <Spinner />
        ) : (
          <Keybind>↵</Keybind>
        )}
      </div>
    </div>
  );
}
