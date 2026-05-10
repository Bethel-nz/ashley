import React from "react";

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost";
  size?: "small" | "normal" | "large";
  active?: boolean;
}

export function Button({ 
  variant = "secondary", 
  size = "normal", 
  active, 
  className = "", 
  children, 
  ...props 
}: ButtonProps) {
  return (
    <button
      data-component="button"
      data-variant={variant}
      data-size={size}
      data-active={active ? "true" : undefined}
      className={className}
      {...props}
    >
      {children}
    </button>
  );
}
