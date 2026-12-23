import type { SVGProps } from "react";

export function StationMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 32 32"
      width="30"
      height="30"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <rect className="station-mark__tile" width="32" height="32" rx="9" />
      <path className="station-mark__dome" d="M7.5 21a8.5 8.5 0 0 1 17 0Z" />
      <rect
        className="station-mark__line"
        x="7.5"
        y="22.6"
        width="17"
        height="2.6"
        rx="1.3"
      />
    </svg>
  );
}

export function PlusIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

export function CopyIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
      <path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </svg>
  );
}

export function CheckIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  );
}

export function ChevronIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="m4 6.5 4 4 4-4" />
    </svg>
  );
}

export function EyeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M1.6 8c1.5-2.5 3.8-3.9 6.4-3.9S12.9 5.5 14.4 8c-1.5 2.5-3.8 3.9-6.4 3.9S3.1 10.5 1.6 8Z" />
      <circle cx="8" cy="8" r="2.1" />
    </svg>
  );
}

export function GlobeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <circle cx="8" cy="8" r="5.9" />
      <ellipse cx="8" cy="8" rx="2.6" ry="5.9" />
      <path d="M2.1 8h11.8" />
    </svg>
  );
}

export function OpenIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M9.5 2.5H13.5V6.5" />
      <path d="M13.5 2.5 7.5 8.5" />
      <path d="M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />
    </svg>
  );
}

export function StaticIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6" />
      <path d="M2.2 6h11.6" />
      <path d="M5 9.4h4.2" />
    </svg>
  );
}

export function ServerIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6" />
      <path d="m5 6.6 2 1.7-2 1.7" />
      <path d="M8.6 10.2h2.6" />
    </svg>
  );
}

export function NitroIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M9 2.4 4.4 8.6h3.2l-1 4.9 4.7-6.4H8l1-4.7Z" />
    </svg>
  );
}

export function DetectIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M6.6 2.4 7.5 4.9l2.5.9-2.5.9-.9 2.5-.9-2.5-2.5-.9 2.5-.9.9-2.5Z" />
      <path d="m11.8 8.6.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6Z" />
    </svg>
  );
}

export function PushIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M8 10.6V3" />
      <path d="m5.2 5.6 2.8-2.8 2.8 2.8" />
      <path d="M2.8 12.6h10.4" />
    </svg>
  );
}

export function CiIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M8 2.2 13 5.1v5.8L8 13.8 3 10.9V5.1L8 2.2Z" />
      <path d="m6.9 6 3.1 2-3.1 2V6Z" />
    </svg>
  );
}

export function SourceIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="m5.6 5.4-2.8 2.6 2.8 2.6" />
      <path d="m10.4 5.4 2.8 2.6-2.8 2.6" />
      <path d="M8.9 3.6 7.1 12.4" />
    </svg>
  );
}

export function BundleIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M8 2.2 13.4 5v6L8 13.8 2.6 11V5L8 2.2Z" />
      <path d="M2.6 5 8 7.8 13.4 5" />
      <path d="M8 7.8v6" />
    </svg>
  );
}

export function ChipIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.2" />
      <path d="M6.8 2.4v2.2M9.2 2.4v2.2M6.8 11.4v2.2M9.2 11.4v2.2" />
      <path d="M2.4 6.8h2.2M2.4 9.2h2.2M11.4 6.8h2.2M11.4 9.2h2.2" />
    </svg>
  );
}

export type ChoiceGlyphName =
  | "static"
  | "bun"
  | "nitro"
  | "detect"
  | "push"
  | "ci"
  | "source"
  | "bundle"
  | "aot";

export function ChoiceGlyph({
  name,
  ...props
}: { name: ChoiceGlyphName } & SVGProps<SVGSVGElement>) {
  switch (name) {
    case "static":
      return <StaticIcon {...props} />;
    case "bun":
      return <ServerIcon {...props} />;
    case "nitro":
      return <NitroIcon {...props} />;
    case "detect":
      return <DetectIcon {...props} />;
    case "push":
      return <PushIcon {...props} />;
    case "ci":
      return <CiIcon {...props} />;
    case "source":
      return <SourceIcon {...props} />;
    case "bundle":
      return <BundleIcon {...props} />;
    case "aot":
      return <ChipIcon {...props} />;
  }
}
