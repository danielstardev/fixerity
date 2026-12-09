import type { ReactNode } from 'react';

/**
 * Line icons from design/Fixerity_Extended_Homepage_Assets/icons (same paths), drawn with
 * `currentColor` so the same icon can be pink on a pale tile or white on a pink button.
 */
const PATHS = {
  logo: <path d="M3 11 12 3l9 8M5 10v11h5v-7h4v7h5V10M8 10l4-4 4 4" />,
  'arrow-right': <path d="M3 12h17m-7-7 7 7-7 7" />,
  'arrow-left': <path d="m12 5-7 7 7 7M5 12h14" />,
  check: <path d="m5 12 4 4L19 6" />,
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M7 2v6m10-6v6M3 10h18" />
    </>
  ),
  chat: (
    <>
      <path d="M21 11a9 9 0 0 1-9 9 10 10 0 0 1-4-.8L3 22l1.5-5A9 9 0 1 1 21 11Z" />
      <path d="M7 10h10M7 14h6" />
    </>
  ),
  'check-circle': (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m7 12 3 3 7-7" />
    </>
  ),
  'credit-card': (
    <>
      <rect x="2" y="5" width="20" height="14" rx="3" />
      <path d="M2 10h20M6 15h2m3 0h1" />
    </>
  ),
  document: <path d="M5 2h9l5 5v15H5zM14 2v6h5M8 12h8m-8 4h8" />,
  dollar: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 5v14m4-11H9a3 3 0 0 0 0 5h5a3 3 0 0 1 0 5H8" />
    </>
  ),
  lightning: <path d="m13 2-9 12h7l-1 8 10-13h-8z" />,
  'shield-check': <path d="M12 2 3 6v6c0 5 4 8 9 10 5-2 9-5 9-10V6zM8 12l3 3 5-6" />,
  sparkles: <path d="M12 2 14.5 9.5 22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5zM4 2v4M2 4h4" />,
  star: <path d="m12 2 3 7 8 1-6 5 2 8-7-4-7 4 2-8-6-5 8-1Z" />,
  user: (
    <>
      <circle cx="12" cy="7" r="4" />
      <path d="M4 21v-3a8 8 0 0 1 16 0v3Z" />
    </>
  ),
  users: (
    <>
      <circle cx="12" cy="7" r="3" />
      <path d="M6 21v-4a6 6 0 0 1 12 0v4zM5 4a3 3 0 0 0 0 6M19 4a3 3 0 0 1 0 6M4 12a5 5 0 0 0-3 5v2h3m16-7a5 5 0 0 1 3 5v2h-3" />
    </>
  ),
  sliders: (
    <>
      <path d="M3 6h18M3 12h18M3 18h18" />
      <circle cx="8" cy="6" r="2" fill="#fff" />
      <circle cx="16" cy="12" r="2" fill="#fff" />
      <circle cx="10" cy="18" r="2" fill="#fff" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V6a4 4 0 0 1 8 0v4M12 14v3" />
    </>
  ),
  headset: (
    <>
      <path d="M3 13v-2a9 9 0 0 1 18 0v5q0 5-7 5" />
      <rect x="2" y="11" width="4" height="7" rx="2" />
      <rect x="18" y="11" width="4" height="7" rx="2" />
    </>
  ),
  'hard-hat': <path d="M3 17h18v4H3ZM5 17V12a7 7 0 0 1 14 0v5M12 5v8" />,
  phone: (
    <>
      <rect x="5" y="2" width="14" height="20" rx="3" />
      <path d="M10 18h4" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  'eye-off': <path d="M3 3l18 18M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.5 6.6A16.6 16.6 0 0 0 2 12s3.6 7 10 7a9.8 9.8 0 0 0 4.3-1M9.9 9.9a3 3 0 0 0 4.2 4.2" />,
  wrench: <path d="M21 3a6 6 0 0 1-7 8L5 21a2 2 0 0 1-3-3l10-9a6 6 0 0 1 8-7l-4 4 2 2z" />,
  /* service categories */
  plumbing: <path d="M3 8h11a5 5 0 0 1 5 5v3h-5v-3H3ZM8 8V4h7M11 2v4M16 19l-2 3h4Z" />,
  hvac: <path d="M12 2v20M3 7l18 10M3 17 21 7M9 4l3 3 3-3M9 20l3-3 3 3" />,
  painting: (
    <>
      <rect x="3" y="3" width="15" height="6" rx="2" />
      <path d="M18 6h3v6h-9v3" />
      <rect x="10" y="15" width="4" height="7" rx="1" />
    </>
  ),
  carpentry: <path d="m3 17 12-12 6 6-12 12Z M12 8l3 3M9 11l3 3M6 14l3 3" />,
  roofing: <path d="m2 12 10-9 10 9M5 10v11h14V10" />,
  leaf: <path d="M4 20Q1 3 21 3q0 18-17 17ZM4 20 16 8" />,
  pest: (
    <>
      <ellipse cx="12" cy="13" rx="5" ry="8" />
      <path d="M12 5v16M3 7l4 3M3 13h4M3 19l4-3M21 7l-4 3M21 13h-4M21 19l-4-3" />
    </>
  ),
  appliance: (
    <>
      <rect x="4" y="2" width="16" height="20" rx="2" />
      <circle cx="12" cy="14" r="5" />
      <path d="M7 6h2m4 0h4" />
    </>
  ),
  drywall: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="1" />
      <path d="M12 3v18M6 7h2m8 10h2" />
    </>
  ),
  flooring: <path d="M3 3h18v18H3ZM3 9h18M3 15h18M9 3v6m6 0v6m-6 0v6" />,
  remodeling: <path d="m2 12 10-9 10 9M5 10v11h14V10M10 21v-6h4v6" />,
  window: (
    <>
      <rect x="3" y="3" width="18" height="18" />
      <path d="M12 3v18M3 12h18" />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 24, className, filled }: { name: IconName; size?: number; className?: string; filled?: boolean }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {PATHS[name]}
    </svg>
  );
}

/** The Fixerity mark: white house on a pink rounded square, plus the wordmark. */
export function Brand() {
  return (
    <span className="brand-mark">
      <span className="brand-badge">
        <Icon name="logo" size={20} />
      </span>
      <span className="brand-name">Fixerity</span>
    </span>
  );
}

/** Pink 3D icons from design/Fixerity_Pink_3D_Icons (served from /icons3d). */
export type Icon3DName =
  | 'appliance-repair'
  | 'award'
  | 'blueprint'
  | 'calculator'
  | 'calendar'
  | 'carpentry'
  | 'chart'
  | 'chat'
  | 'check'
  | 'checklist'
  | 'cleaning'
  | 'clock'
  | 'close'
  | 'coins'
  | 'construction'
  | 'credit-card'
  | 'crown'
  | 'database'
  | 'deal'
  | 'desktop'
  | 'document'
  | 'doors'
  | 'download'
  | 'drywall'
  | 'electrical'
  | 'excavation'
  | 'fencing'
  | 'files'
  | 'flooring'
  | 'folder'
  | 'gift'
  | 'growth'
  | 'hard-hat'
  | 'heart'
  | 'home'
  | 'hvac'
  | 'idea'
  | 'key'
  | 'landscaping'
  | 'laptop'
  | 'like'
  | 'lock'
  | 'masonry'
  | 'measure'
  | 'message'
  | 'mobile'
  | 'money-bag'
  | 'notification'
  | 'painting'
  | 'pest-control'
  | 'pie-chart'
  | 'plumbing'
  | 'print'
  | 'remodeling'
  | 'rocket'
  | 'roofing'
  | 'ruler'
  | 'search'
  | 'settings'
  | 'shield'
  | 'star'
  | 'target'
  | 'tools'
  | 'trophy'
  | 'upload'
  | 'user'
  | 'users'
  | 'wallet'
  | 'waterproofing'
  | 'windows';

/**
 * The files in public/icons3d are the pack's artwork with the white background cut out and
 * trimmed, so they sit on any surface.
 */
export function Icon3D({ name, size = 56, className }: { name: Icon3DName; size?: number; className?: string }) {
  return <img src={`/icons3d/${name}.svg`} alt="" width={size} height={size} loading="lazy" className={`icon3d ${className ?? ''}`} />;
}
