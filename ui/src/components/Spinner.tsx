import React from "react";

export function Spinner({ className }: { className?: string }) {
  // 16 squares (4x4 grid)
  const squares = Array.from({ length: 16 }, (_, i) => {
    const outerIndices = new Set([1, 2, 4, 7, 8, 11, 13, 14]);
    const cornerIndices = new Set([0, 3, 12, 15]);
    const isCorner = cornerIndices.has(i);
    const isOuter = outerIndices.has(i);
    
    return {
      id: i,
      x: (i % 4) * 4,
      y: Math.floor(i / 4) * 4,
      isCorner,
      isOuter,
      delay: Math.random() * 1.5,
      duration: 1 + Math.random() * 1,
    };
  });

  return (
    <svg
      viewBox="0 0 15 15"
      data-component="spinner"
      className={className}
      fill="currentColor"
    >
      {squares.map((s) => (
        <rect
          key={s.id}
          x={s.x}
          y={s.y}
          width="3"
          height="3"
          rx="1"
          style={{
            opacity: s.isCorner ? 0 : undefined,
            animation: s.isCorner
              ? undefined
              : `${s.isOuter ? "pulse-opacity-dim" : "pulse-opacity"} ${s.duration}s ease-in-out infinite`,
            animationFillMode: s.isCorner ? undefined : "both",
            animationDelay: s.isCorner ? undefined : `${s.delay}s`,
          }}
        />
      ))}
    </svg>
  );
}
