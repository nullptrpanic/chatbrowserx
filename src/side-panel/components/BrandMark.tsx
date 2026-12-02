import { useId } from 'react';

export interface BrandMarkProps {
  readonly size?: number;
  readonly className?: string;
}

/** Geometric ChatBrowserX brand emblem (dual-track refractive X with emerald status node). */
export function BrandMark({ size = 24, className }: BrandMarkProps) {
  const id = useId();
  const bgId = `cbx-brand-bg-${id}`;
  const trackId = `cbx-brand-track-${id}`;
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="40" y1="24" x2="472" y2="488" gradientUnits="userSpaceOnUse">
          <stop stopColor="#1E222D" />
          <stop offset="1" stopColor="#0E1016" />
        </linearGradient>
        <linearGradient
          id={trackId}
          x1="120"
          y1="120"
          x2="392"
          y2="392"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#8B97FF" />
          <stop offset="1" stopColor="#4E5EF0" />
        </linearGradient>
      </defs>
      <rect x="24" y="24" width="464" height="464" rx="116" fill={`url(#${bgId})`} />
      <rect
        x="30"
        y="30"
        width="452"
        height="452"
        rx="110"
        stroke="#FFFFFF"
        strokeOpacity="0.13"
        strokeWidth="10"
      />
      <path
        d="M148 148L364 364"
        stroke={`url(#${trackId})`}
        strokeWidth="64"
        strokeLinecap="round"
      />
      <path d="M364 148L148 364" stroke="#F5F7FC" strokeWidth="64" strokeLinecap="round" />
      <circle cx="378" cy="134" r="24" fill="#6CD4A2" />
    </svg>
  );
}
