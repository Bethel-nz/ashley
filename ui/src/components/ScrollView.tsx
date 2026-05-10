import React, { useState, useEffect, useRef, useCallback } from "react";

interface ScrollViewProps {
  children: React.ReactNode;
  className?: string;
}

export function ScrollView({ children, className = "" }: ScrollViewProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const [showThumb, setShowThumb] = useState(false);
  const [thumbHeight, setThumbHeight] = useState(0);
  const [thumbTop, setThumbTop] = useState(0);
  const [isHovered, setIsHovered] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const updateThumb = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const { scrollTop, scrollHeight, clientHeight } = viewport;
    if (scrollHeight <= clientHeight || scrollHeight === 0) {
      setShowThumb(false);
      return;
    }

    setShowThumb(true);
    const trackPadding = 8;
    const trackHeight = clientHeight - trackPadding * 2;
    const height = Math.max((clientHeight / scrollHeight) * trackHeight, 32);
    const maxScrollTop = scrollHeight - clientHeight;
    const maxThumbTop = trackHeight - height;
    const top = maxScrollTop > 0 ? (scrollTop / maxScrollTop) * maxThumbTop : 0;

    setThumbHeight(height);
    setThumbTop(trackPadding + top);
  }, []);

  useEffect(() => {
    updateThumb();
    const viewport = viewportRef.current;
    if (!viewport) return;

    const observer = new ResizeObserver(updateThumb);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);

    return () => observer.disconnect();
  }, [updateThumb]);

  const onThumbPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    setIsDragging(true);
    const startY = e.clientY;
    const startScrollTop = viewportRef.current?.scrollTop || 0;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const deltaY = moveEvent.clientY - startY;
      const { scrollHeight, clientHeight } = viewportRef.current!;
      const maxScrollTop = scrollHeight - clientHeight;
      const trackHeight = clientHeight - 16;
      const maxThumbTop = trackHeight - thumbHeight;
      if (maxThumbTop > 0) {
        const scrollDelta = deltaY * (maxScrollTop / maxThumbTop);
        viewportRef.current!.scrollTop = startScrollTop + scrollDelta;
      }
    };

    const onPointerUp = () => {
      setIsDragging(false);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  };

  return (
    <div 
      className={`scroll-view ${className}`}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div 
        ref={viewportRef}
        className="scroll-view__viewport"
        onScroll={updateThumb}
      >
        {children}
      </div>
      {showThumb && (
        <div 
          ref={thumbRef}
          className="scroll-view__thumb"
          data-visible={isHovered || isDragging}
          data-dragging={isDragging}
          onPointerDown={onThumbPointerDown}
          style={{
            height: `${thumbHeight}px`,
            transform: `translateY(${thumbTop}px)`,
          }}
        />
      )}
    </div>
  );
}
