import { useId } from 'react';

export interface BrandMarkProps {
  readonly size?: number;
  readonly className?: string;
}

/** Geometric ChatBrowserX brand emblem (browser viewport + active right side panel with X). */
export function BrandMark({ size = 24, className }: BrandMarkProps) {
  const id = useId();
  const bgId = `cbx-brand-bg-${id}`;
  const paneId = `cbx-brand-pane-${id}`;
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
        <linearGradient id={bgId} x1="48" y1="32" x2="464" y2="480" gradientUnits="userSpaceOnUse">
          <stop stopColor="#252936" />
          <stop offset="1" stopColor="#111318" />
        </linearGradient>
        <linearGradient
          id={paneId}
          x1="296"
          y1="100"
          x2="404"
          y2="412"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#D8DEFF" />
        </linearGradient>
      </defs>
      <rect x="20" y="20" width="472" height="472" rx="116" fill={`url(#${bgId})`} />
      <rect
        x="22"
        y="22"
        width="468"
        height="468"
        rx="114"
        stroke="#FFFFFF"
        strokeOpacity="0.1"
        strokeWidth="4"
      />
      <rect
        x="96"
        y="114"
        width="320"
        height="284"
        rx="46"
        stroke="#FFFFFF"
        strokeOpacity="0.34"
        strokeWidth="28"
      />
      <rect x="134" y="176" width="96" height="28" rx="14" fill="#FFFFFF" fillOpacity="0.86" />
      <rect x="134" y="230" width="68" height="26" rx="13" fill="#FFFFFF" fillOpacity="0.46" />
      <rect x="272" y="100" width="146" height="312" rx="42" fill={`url(#${paneId})`} />
      <path
        d="M317 212L373 300M373 212L317 300"
        stroke="#16181F"
        strokeWidth="30"
        strokeLinecap="round"
      />
    </svg>
  );
}
