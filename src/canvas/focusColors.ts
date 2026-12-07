import type { FocusColor, FocusRestrictionMode } from "../../shared/types";

export interface FocusBadgeInfo {
  id: string;
  name: string;
  color: FocusColor;
  locked: boolean;
  restrictionMode: FocusRestrictionMode;
  isActiveSession: boolean;
}

export const FOCUS_COLOR_LIST: FocusColor[] = [
  "amber",
  "indigo",
  "emerald",
  "rose",
  "violet",
  "sky",
];

export const FOCUS_COLOR_THEMES: Record<
  FocusColor,
  {
    dot: string;
    pill: string;
    activeButton: string;
    cardBorder: string;
    cardBg: string;
    ringClass: string;
    borderClass: string;
    textAccent: string;
  }
> = {
  amber: {
    dot: "bg-amber-500",
    pill: "bg-amber-100 text-amber-800 border-amber-200/80",
    activeButton: "bg-amber-500 text-white ring-amber-500",
    cardBorder: "border-amber-200/90",
    cardBg: "bg-amber-50/70",
    ringClass: "focus-spotlight-ring-amber",
    borderClass: "border-amber-500",
    textAccent: "text-amber-700",
  },
  indigo: {
    dot: "bg-indigo-500",
    pill: "bg-indigo-100 text-indigo-800 border-indigo-200/80",
    activeButton: "bg-indigo-600 text-white ring-indigo-600",
    cardBorder: "border-indigo-200/90",
    cardBg: "bg-indigo-50/70",
    ringClass: "focus-spotlight-ring-indigo",
    borderClass: "border-indigo-500",
    textAccent: "text-indigo-700",
  },
  emerald: {
    dot: "bg-emerald-500",
    pill: "bg-emerald-100 text-emerald-800 border-emerald-200/80",
    activeButton: "bg-emerald-600 text-white ring-emerald-600",
    cardBorder: "border-emerald-200/90",
    cardBg: "bg-emerald-50/70",
    ringClass: "focus-spotlight-ring-emerald",
    borderClass: "border-emerald-500",
    textAccent: "text-emerald-700",
  },
  rose: {
    dot: "bg-rose-500",
    pill: "bg-rose-100 text-rose-800 border-rose-200/80",
    activeButton: "bg-rose-600 text-white ring-rose-600",
    cardBorder: "border-rose-200/90",
    cardBg: "bg-rose-50/70",
    ringClass: "focus-spotlight-ring-rose",
    borderClass: "border-rose-500",
    textAccent: "text-rose-700",
  },
  violet: {
    dot: "bg-violet-500",
    pill: "bg-violet-100 text-violet-800 border-violet-200/80",
    activeButton: "bg-violet-600 text-white ring-violet-600",
    cardBorder: "border-violet-200/90",
    cardBg: "bg-violet-50/70",
    ringClass: "focus-spotlight-ring-violet",
    borderClass: "border-violet-500",
    textAccent: "text-violet-700",
  },
  sky: {
    dot: "bg-sky-500",
    pill: "bg-sky-100 text-sky-800 border-sky-200/80",
    activeButton: "bg-sky-600 text-white ring-sky-600",
    cardBorder: "border-sky-200/90",
    cardBg: "bg-sky-50/70",
    ringClass: "focus-spotlight-ring-sky",
    borderClass: "border-sky-500",
    textAccent: "text-sky-700",
  },
};
