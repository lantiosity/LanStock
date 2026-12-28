export function BrandMark({ size = 36, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect x="1" y="1" width="46" height="46" rx="14" fill="#E7A23C" />
      <rect x="11.5" y="11.5" width="7.5" height="25" rx="3.75" fill="#143A31" />
      <rect x="11.5" y="29" width="23" height="7.5" rx="3.75" fill="#143A31" />
      <rect x="23.5" y="11.5" width="14" height="5.2" rx="2.6" fill="#143A31" opacity="0.86" />
      <rect x="23.5" y="20.4" width="9" height="5.2" rx="2.6" fill="#143A31" opacity="0.56" />
      <circle cx="39.5" cy="37.5" r="3.2" fill="#FAF6EC" />
      <path d="M39.5 10.5v6M36.5 13.5h6" stroke="#FAF6EC" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
