import type { LucideIcon } from "lucide-react";

type Tone = "accent" | "teal" | "ink" | "clay";

const toneClasses: Record<Tone, string> = {
  accent: "bg-[var(--accent-soft)] text-[var(--accent-strong)]",
  teal: "bg-[#e6efed] text-[var(--teal)]",
  ink: "bg-[#e9e7e1] text-[var(--ink-3)]",
  clay: "bg-[#f4e7e3] text-[#a2644f]",
};

export default function StatCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "accent",
}: {
  label: string;
  value: string;
  hint: string;
  icon: LucideIcon;
  tone?: Tone;
}) {
  return (
    <div className="stat-card card card-hover flex flex-col justify-between gap-3 p-4 sm:gap-5 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <span className="pt-0.5 text-[11.5px] font-medium tracking-wide text-[var(--muted)] sm:pt-1 sm:text-[12px]">
          {label}
        </span>
        <span
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg sm:h-8 sm:w-8 ${toneClasses[tone]}`}
          aria-hidden
        >
          <Icon size={14} strokeWidth={1.8} />
        </span>
      </div>
      <div>
        <div className="font-display text-[25px] font-semibold leading-none tracking-tight text-[var(--ink)] sm:text-[29px]">
          {value}
        </div>
        <div className="stat-card-hint mt-1.5 text-[11px] leading-5 text-[var(--muted-2)] sm:mt-2 sm:text-[11.5px]">{hint}</div>
      </div>
    </div>
  );
}
