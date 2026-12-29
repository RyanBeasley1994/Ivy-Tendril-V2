/** What the Automations form can say, and how a cron expression reads back in words. */

export type Frequency = "hourly" | "daily" | "weekdays" | "weekly" | "monthly" | "custom";

export interface When {
  frequency: Frequency;
  /** "HH:MM", for everything but hourly and custom. */
  time: string;
  /** 0-6, Sunday first, for weekly. */
  weekday: number;
  /** 1-28, for monthly. */
  day: number;
  /** 0-59, for hourly. */
  minute: number;
  custom: string;
}

export const DEFAULT_WHEN: When = { frequency: "daily", time: "09:00", weekday: 1, day: 1, minute: 0, custom: "0 9 * * *" };

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function hm(time: string): [number, number] {
  const [h, m] = time.split(":").map((part) => Number.parseInt(part, 10));
  return [Number.isFinite(h) ? Math.min(Math.max(h, 0), 23) : 9, Number.isFinite(m) ? Math.min(Math.max(m, 0), 59) : 0];
}

/** The five-field expression for a choice in the form. */
export function toCron(when: When): string {
  const [hour, minute] = hm(when.time);
  switch (when.frequency) {
    case "hourly":
      return `${Math.min(Math.max(when.minute, 0), 59)} * * * *`;
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly":
      return `${minute} ${hour} * * ${when.weekday}`;
    case "monthly":
      return `${minute} ${hour} ${Math.min(Math.max(when.day, 1), 28)} * *`;
    case "custom":
      return when.custom.trim().split(/\s+/).join(" ");
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "UTC+1", "UTC-5:30", "UTC". */
export function offsetLabel(offsetMinutes: number): string {
  if (!offsetMinutes) return "UTC";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${pad(abs % 60)}` : ""}`;
}

/** An expression in words, or the expression itself when it is not one of the simple shapes. */
export function describeCron(cron: string): string {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return cron;
  const [minute, hour, dom, month, dow] = f;
  const num = (text: string) => /^\d+$/.test(text);
  if (month !== "*") return `Cron ${cron}`;
  if (num(minute) && hour === "*" && dom === "*" && dow === "*") return `Every hour, at ${pad(Number(minute))} past`;
  if (!num(minute) || !num(hour)) return `Cron ${cron}`;
  const at = `${pad(Number(hour))}:${pad(Number(minute))}`;
  if (dom === "*" && dow === "*") return `Every day at ${at}`;
  if (dom === "*" && dow === "1-5") return `Every weekday at ${at}`;
  if (dom === "*" && num(dow)) return `Every ${WEEKDAYS[Number(dow) % 7]} at ${at}`;
  if (num(dom) && dow === "*") return `On day ${Number(dom)} of every month at ${at}`;
  return `Cron ${cron}`;
}

/** Whether the text is shaped like a cron expression. The server has the last word (it also bounds how often one may fire). */
export function looksLikeCron(text: string): boolean {
  return text.trim().split(/\s+/).length === 5;
}
