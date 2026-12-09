import { cn } from "@/lib/utils";

export function StatRow({
  label,
  value,
  urgent = false,
  title,
}: {
  label: string;
  value: string;
  urgent?: boolean;
  title?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-stroke/60 pb-1 last:border-b-0 last:pb-0">
      <span className="text-black/50">{label}</span>
      <span
        title={title}
        className={cn(
          "text-right font-bold text-neutral-800",
          urgent && "text-error",
        )}
      >
        {value}
      </span>
    </div>
  );
}
