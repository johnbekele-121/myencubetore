export function Spinner({ size = "md", label = "Loading" }: { size?: "sm" | "md" | "lg"; label?: string }) {
  return <span className="mye-spinner" data-size={size} role="status" aria-label={label} />;
}
