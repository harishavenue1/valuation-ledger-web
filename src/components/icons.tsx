// small single-colour icons (they take the surrounding text colour) — used instead of emoji so the chart toolbars stay muted
const base = { width: 18, height: 18, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" } as const;
export const EyeIcon = ({ off = false, size = 18 }: { off?: boolean; size?: number }) => (
  <svg {...base} width={size} height={size}>
    <path d="M2 10s3-6 8-6 8 6 8 6-3 6-8 6-8-6-8-6z" />
    <circle cx="10" cy="10" r="2.4" />
    {off && <path d="M3 17L17 3" />}
  </svg>
);
export const PinIcon = () => (
  <svg {...base}>
    <path d="M12 3l5 5-3 1-3 3 .5 3.5-1 1L6 12.5l-3 3.5M9.5 4.5L8 6l-.5 3" />
  </svg>
);
export const UndoIcon = () => (
  <svg {...base}>
    <path d="M7 5L3 9l4 4M3 9h8a5 5 0 010 10" />
  </svg>
);
export const TrashIcon = () => (
  <svg {...base}>
    <path d="M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11M9 9v5M11 9v5" />
  </svg>
);
export const CopyIcon = () => (
  <svg {...base}>
    <rect x="7" y="7" width="9" height="9" rx="1" />
    <path d="M13 7V5a1 1 0 00-1-1H5a1 1 0 00-1 1v7a1 1 0 001 1h2" />
  </svg>
);
export const CloseIcon = () => (
  <svg {...base}>
    <path d="M5 5l10 10M15 5L5 15" />
  </svg>
);
