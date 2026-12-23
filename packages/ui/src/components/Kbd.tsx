import type { HTMLAttributes } from "react";

export function Kbd({ className = "", ...rest }: HTMLAttributes<HTMLElement>) {
  return <kbd className={`mye-kbd ${className}`.trim()} {...rest} />;
}
