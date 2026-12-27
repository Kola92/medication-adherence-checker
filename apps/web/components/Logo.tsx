// MedTrack's mark: an adherence ring around a capsule. Same artwork as app/icon.svg (the favicon).
export function Logo({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id="medtrack-logo-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#4338CA" />
          <stop offset="1" stopColor="#818CF8" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14" fill="url(#medtrack-logo-gradient)" />
      <circle cx="32" cy="32" r="19" fill="none" stroke="#fff" strokeOpacity=".3" strokeWidth="6" />
      <path d="M32 13a19 19 0 1 1-18.1 24.9" fill="none" stroke="#fff" strokeWidth="6" strokeLinecap="round" />
      <g transform="rotate(-45 32 32)">
        <rect x="22" y="27" width="20" height="10" rx="5" fill="#fff" />
        <path d="M32 27h5a5 5 0 0 1 0 10h-5z" fill="#C7D2FE" />
      </g>
    </svg>
  );
}
