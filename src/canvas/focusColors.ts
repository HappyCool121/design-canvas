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
    pill: "bg-amber-100 text-amber-800 border-amber-200/80 dark:border-transparent dark:bg-[#332b1e] dark:text-[#f0cf93]",
    activeButton: "bg-amber-500 text-white ring-amber-500 dark:bg-[#3a3020] dark:text-[#f5c86b] dark:ring-0",
    cardBorder: "border-amber-200/90 dark:border-transparent",
    cardBg: "bg-amber-50/70 dark:bg-[#2d3039]",
    ringClass: "focus-spotlight-ring-amber",
    borderClass: "border-amber-500 dark:border-amber-400/85",
    textAccent: "text-amber-700 dark:text-amber-300",
  },
  indigo: {
    dot: "bg-indigo-500",
    pill: "bg-indigo-100 text-indigo-800 border-indigo-200/80 dark:border-transparent dark:bg-[#2a2d3d] dark:text-[#c7d2fe]",
    activeButton: "bg-indigo-600 text-white ring-indigo-600 dark:bg-[#2e3245] dark:text-[#c7d2fe] dark:ring-0",
    cardBorder: "border-indigo-200/90 dark:border-transparent",
    cardBg: "bg-indigo-50/70 dark:bg-[#2d3039]",
    ringClass: "focus-spotlight-ring-indigo",
    borderClass: "border-indigo-500 dark:border-indigo-400/85",
    textAccent: "text-indigo-700 dark:text-indigo-300",
  },
  emerald: {
    dot: "bg-emerald-500",
    pill: "bg-emerald-100 text-emerald-800 border-emerald-200/80 dark:border-transparent dark:bg-[#1f312b] dark:text-[#8ce0ba]",
    activeButton: "bg-emerald-600 text-white ring-emerald-600 dark:bg-[#1f352d] dark:text-[#8ce0ba] dark:ring-0",
    cardBorder: "border-emerald-200/90 dark:border-transparent",
    cardBg: "bg-emerald-50/70 dark:bg-[#2d3039]",
    ringClass: "focus-spotlight-ring-emerald",
    borderClass: "border-emerald-500 dark:border-emerald-400/85",
    textAccent: "text-emerald-700 dark:text-emerald-300",
  },
  rose: {
    dot: "bg-rose-500",
    pill: "bg-rose-100 text-rose-800 border-rose-200/80 dark:border-transparent dark:bg-[#38232a] dark:text-[#f7b8c4]",
    activeButton: "bg-rose-600 text-white ring-rose-600 dark:bg-[#3d252d] dark:text-[#f7b8c4] dark:ring-0",
    cardBorder: "border-rose-200/90 dark:border-transparent",
    cardBg: "bg-rose-50/70 dark:bg-[#2d3039]",
    ringClass: "focus-spotlight-ring-rose",
    borderClass: "border-rose-500 dark:border-rose-400/85",
    textAccent: "text-rose-700 dark:text-rose-300",
  },
  violet: {
    dot: "bg-violet-500",
    pill: "bg-violet-100 text-violet-800 border-violet-200/80 dark:border-transparent dark:bg-[#2e2740] dark:text-[#d4c7f7]",
    activeButton: "bg-violet-600 text-white ring-violet-600 dark:bg-[#332b47] dark:text-[#d4c7f7] dark:ring-0",
    cardBorder: "border-violet-200/90 dark:border-transparent",
    cardBg: "bg-violet-50/70 dark:bg-[#2d3039]",
    ringClass: "focus-spotlight-ring-violet",
    borderClass: "border-violet-500 dark:border-violet-400/85",
    textAccent: "text-violet-700 dark:text-violet-300",
  },
  sky: {
    dot: "bg-sky-500",
    pill: "bg-sky-100 text-sky-800 border-sky-200/80 dark:border-transparent dark:bg-[#202e3a] dark:text-[#a8d8f5]",
    activeButton: "bg-sky-600 text-white ring-sky-600 dark:bg-[#233443] dark:text-[#a8d8f5] dark:ring-0",
    cardBorder: "border-sky-200/90 dark:border-transparent",
    cardBg: "bg-sky-50/70 dark:bg-[#2d3039]",
    ringClass: "focus-spotlight-ring-sky",
    borderClass: "border-sky-500 dark:border-sky-400/85",
    textAccent: "text-sky-700 dark:text-sky-300",
  },
};
