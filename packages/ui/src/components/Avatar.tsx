import type { CSSProperties } from "react";

export interface AvatarProps {
  initials: string;
  /** Persona color (data, a #rrggbb string). Falls back to the accent token. */
  color?: string | undefined;
  size?: "sm" | "md" | "lg";
  /** Accessible name; omit to mark the avatar decorative. */
  label?: string;
}

export function Avatar({ initials, color, size = "md", label }: AvatarProps) {
  const style = color && /^#[0-9a-fA-F]{6}$/.test(color) ? ({ "--avatar-color": color } as CSSProperties) : undefined;
  return (
    <span className="mye-avatar" data-size={size} style={style} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
      {initials.slice(0, 2)}
    </span>
  );
}
