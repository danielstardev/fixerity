/* Line icons of design/Fixerity_Tradesperson_Dashboard_Final and design/Fixerity_Customer_Dashboard_Final (assets/icons): 24-unit grid, 1.65 stroke, round caps,
   drawn in the current text colour. The shapes are the kit's own paths, inlined so they can be recoloured. */
const PATHS = {
  'activity': '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
  'arrow-right': '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  'bell': '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4M12 2V1"/>',
  'box': '<path d="m12 2 10 5v10l-10 5-10-5V7zM2 7l10 5 10-5M12 12v10M7 4.5l10 5"/>',
  'briefcase': '<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M8 7V4h8v3M2 13h20M10 13v2h4v-2"/>',
  'calendar': '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 2v6M17 2v6M3 10h18"/>',
  'card': '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
  'check': '<path d="m5 12 4 4L19 6"/>',
  'check-circle': '<circle cx="12" cy="12" r="10"/><path d="m7 12 3 3 7-7"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-right': '<path d="m9 5 7 7-7 7"/>',
  'clipboard': '<rect x="5" y="4" width="14" height="18" rx="2"/><rect x="9" y="2" width="6" height="4" rx="1"/><path d="M9 10h6m-6 4h6m-6 4h6"/>',
  'coins': '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v5c0 1.7 4 3 9 3s9-1.3 9-3V5M3 10v5c0 1.7 4 3 9 3s9-1.3 9-3v-5M3 15v4c0 1.7 4 3 9 3s9-1.3 9-3v-4"/>',
  'document': '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  'flask': '<path d="M9 2h6M10 2v7l-6 10a2 2 0 0 0 2 3h12a2 2 0 0 0 2-3L14 9V2M8 15h8"/>',
  'handshake': '<path d="m2 7 4-4 5 3 4-1 7 5-3 7-4 3-3-2-2 1-6-6zM6 6l5 5 3-2 5 5M5 12l-2 2 6 6M10 15l4 4M13 13l4 4"/>',
  'hardhat': '<path d="M3 18v-2a9 9 0 0 1 5-8V4h8v4a9 9 0 0 1 5 8v2M9 4v9M15 4v9M2 18h20v3H2z"/>',
  'home': '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>',
  'layers': '<path d="m12 3 10 6-10 6L2 9zM2 13l10 6 10-6M2 17l10 6 10-6"/>',
  'logout': '<path d="M11 3H4v18h7M10 12h12m-5-5 5 5-5 5"/>',
  'map-pin': '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  'menu': '<path d="M3 5h18M3 12h18M3 19h18"/>',
  'message': '<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H3l2.6-4A8.5 8.5 0 1 1 21 11.5Z"/><path d="M8 12h8"/>',
  'microphone': '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v4M8 23h8"/>',
  'pause': '<path d="M9 5v14M15 5v14"/>',
  'play': '<path d="m8 5 12 7-12 7z"/>',
  'search': '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  'send': '<path d="m2 3 20 9-20 9 5-9zM7 12h15"/>',
  'settings': '<circle cx="12" cy="12" r="3"/><path d="M10 2h4l.8 3.1 2.2 1.3 3.1-.8 2 3.4-2.2 2.3v2.5l2.2 2.3-2 3.4-3.1-.8-2.2 1.3L14 22h-4l-.8-3.1L7 17.6l-3.1.8-2-3.4 2.2-2.3v-2.5L1.9 7.9l2-3.4 3.1.8 2.2-1.3z"/>',
  'shield': '<path d="m12 2 9 4v6c0 5-4 8-9 10-5-2-9-5-9-10V6z"/><path d="m8 12 3 3 5-6"/>',
  'shield-check': '<path d="M12 2 3 6v6c0 5 5 8 9 10 4-2 9-5 9-10V6z"/><path d="m8 12 3 3 5-6"/>',
  'sliders': '<path d="M2 5h20M2 12h20M2 19h20"/><circle fill="white" cx="8" cy="5" r="2"/><circle fill="white" cx="16" cy="12" r="2"/><circle fill="white" cx="10" cy="19" r="2"/>',
  'sparkles': '<path d="M12 2c.8 6 4 9.2 10 10-6 .8-9.2 4-10 10-.8-6-4-9.2-10-10 6-.8 9.2-4 10-10Z"/><path d="M3 3v4M1 5h4M21 17v5M18.5 19.5h5"/>',
  'star': '<path d="m12 2 3.1 6.2 6.9 1-5 4.9 1.2 6.9-6.2-3.3L5.8 21 7 14.1 2 9.2l6.9-1z"/>',
  'tag': '<path d="M3 12 12 3h9v9l-9 9z"/><circle cx="17" cy="7" r="1"/>',
  'tools': '<path d="M14 6a5 5 0 0 0-6-5l3 3-3 3-3-3a5 5 0 0 0 6 6l9 9a2 2 0 0 1-3 3l-9-9M15 9l5-5 2 2-5 5M9 15l-6 6a2 2 0 0 1-2-3l6-6"/>',
  'users': '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M20 21v-2a4 4 0 0 0-3-3.8M3 20H1v-2a4 4 0 0 1 2-3"/><circle cx="10" cy="7" r="4"/><path d="M17 3.5a4 4 0 0 1 0 7.5"/>',
  'wrench': '<path d="M21 4a6 6 0 0 1-8 8l-8 8a2 2 0 0 1-3-3l8-8a6 6 0 0 1 8-8l-4 4 3 3z"/>',
  'zap': '<path d="m13 2-10 12h8l-1 8 11-13h-8z"/>',
} as const;

export type FxIconName = keyof typeof PATHS;

export function FxIcon({ name, size = 24, className }: { name: FxIconName; size?: number; className?: string }) {
  return (
    <svg className={`fx-icon${className ? ` ${className}` : ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" dangerouslySetInnerHTML={{ __html: PATHS[name] }} />
  );
}
