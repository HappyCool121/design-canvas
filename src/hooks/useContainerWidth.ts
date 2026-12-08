import { useEffect, useState } from "react";

/**
 * Tracks the pixel width of a container element (falling back to window.innerWidth)
 * using ResizeObserver so floating canvas chrome can cull cleanly inside split panes.
 */
export function useContainerWidth(
  containerRef: React.RefObject<HTMLElement | null>,
): number {
  const [width, setWidth] = useState<number>(() => {
    if (typeof window !== "undefined") {
      return containerRef.current?.clientWidth || window.innerWidth || 1200;
    }
    return 1200;
  });

  useEffect(() => {
    const el = containerRef.current;
    const measure = () => {
      const next = el?.clientWidth || window.innerWidth || 1200;
      setWidth((prev) => (prev === next ? prev : next));
    };

    measure();

    if (el && typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }

    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [containerRef]);

  return width;
}
