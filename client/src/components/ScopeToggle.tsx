export type Scope = "total" | "personal" | "joint";

const SCOPES: readonly Scope[] = ["total", "personal", "joint"];

/**
 * Compact Total / Personal / Joint segmented toggle used in card headers
 * (Dashboard "Monthly Pace", Recurring "Annual cost").
 */
export function ScopeToggle({
  value,
  onChange,
  className = "",
}: {
  value: Scope;
  onChange: (v: Scope) => void;
  className?: string;
}) {
  return (
    <div className={`flex shrink-0 items-center gap-0.5 rounded-lg bg-secondary p-0.5 text-xs font-medium ${className}`}>
      {SCOPES.map((v) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          className={`rounded-md px-2 py-1 capitalize transition-colors ${
            value === v
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {v.charAt(0).toUpperCase() + v.slice(1)}
        </button>
      ))}
    </div>
  );
}
