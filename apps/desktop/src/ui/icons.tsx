import type { ReactNode } from "react";

/** One of the window's small drawings. The control it is in has the name. */
export function Icon({ name, size = 18 }: { name: keyof typeof SHAPES; size?: number }) {
  return (
    <svg
      className="icon"
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {SHAPES[name]}
    </svg>
  );
}

const SHAPES = {
  undo: <path d="M7 5 3.5 8.5 7 12M4 8.5h8a4 4 0 0 1 0 8H9" />,
  redo: <path d="m13 5 3.5 3.5L13 12M16 8.5H8a4 4 0 0 0 0 8h3" />,
  split: <path d="M10 3v14M6 6H3v8h3M14 6h3v8h-3" />,
  bin: <path d="M4 6h12M8 6V4h4v2M6 6l.7 10h6.6L14 6" />,
  play: <path d="M7 4.5v11l8.5-5.5z" fill="currentColor" />,
  pause: <path d="M7 5v10M13 5v10" strokeWidth="3.2" />,
  start: <path d="M5 5v10M15 5l-7 5 7 5z" />,
  end: <path d="M15 5v10M5 5l7 5-7 5z" />,
  plus: <path d="M10 4v12M4 10h12" />,
  close: <path d="m5.5 5.5 9 9M14.5 5.500l-9 9" />,
  down: <path d="m6 8 4 4 4-4" />,
  more: <path d="M4.5 10h.01M10 10h.01M15.5 10h.01" strokeWidth="2.6" />,
  zoomIn: (
    <path d="M8.5 3.500a5 5 0 1 0 0 10 5 5 0 0 0 0-10ZM12.2 12.2 16.5 16.500M8.5 6.500v4M6.5 8.500h4" />
  ),
  zoomOut: <path d="M8.5 3.500a5 5 0 1 0 0 10 5 5 0 0 0 0-10ZM12.2 12.2 16.5 16.500M6.5 8.500h4" />,
  fit: <path d="M3 7.500V4h3.500M13.500 4H17v3.500M17 12.500V16h-3.500M6.500 16H3v-3.500" />,
  hidden: <path d="M3 10s2.5-4.5 7-4.500S17 10 17 10s-2.5 4.5-7 4.500S3 10 3 10ZM4 16 16 4" />,
  muted: <path d="M4 8v4h3l4 3.500v-11L7 8ZM14 8l3.5 4M17.5 8 14 12" />,
  panel: <path d="M3 4.500h14v11H3ZM8 4.500v11" />,
  warning: <path d="M10 3.5 17.5 16h-15ZM10 8.500v3.500M10 14h.01" />,
  folder: <path d="M3 5.500h5l1.5 2H17v8H3Z" />,
  picture: <path d="M3 4h14v12H3ZM4 14l4-4 3 3 2-2 3.5 3.5" />,
} satisfies Record<string, ReactNode>;
