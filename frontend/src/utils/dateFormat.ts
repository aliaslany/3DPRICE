import { Lang } from "../i18n/translations";

/**
 * Formats an ISO timestamp using Jalali (Shamsi) calendar when `lang === "fa"`,
 * or concise Gregorian format when `lang === "en"`.
 */
export function formatLocalizedDate(
  isoOrDate: string | Date,
  lang: Lang,
  withTime = false
): string {
  const date = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(date.getTime())) {
    return typeof isoOrDate === "string" ? isoOrDate.slice(0, 10) : "";
  }
  const locale = lang === "fa" ? "fa-IR-u-ca-persian" : "en-US";
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: withTime ? "short" : "2-digit",
      day: "2-digit",
      ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
