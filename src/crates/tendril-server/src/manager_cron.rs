//! Five-field cron expressions (`minute hour day-of-month month day-of-week`) for the manager's
//! recurring schedules.
//!
//! Each field takes `*`, a number, a list (`1,15`), a range (`9-17`) and a step (`*/15`, `0-30/10`).
//! Day-of-week is 0-7 with 0 and 7 both Sunday. As in classic cron, when both day-of-month and
//! day-of-week are restricted a day matches if *either* does. Times are wall-clock times at a fixed
//! offset from UTC, because the daemon's machine is usually on UTC.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Timelike, Utc};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cron {
    minutes: Vec<u32>,
    hours: Vec<u32>,
    days: Vec<u32>,
    months: Vec<u32>,
    weekdays: Vec<u32>,
    days_any: bool,
    weekdays_any: bool,
}

/// A schedule that fires more often than this is a busy loop in disguise.
pub const MIN_INTERVAL_MINUTES: i64 = 10;

fn field(text: &str, low: u32, high: u32, name: &str) -> Result<(Vec<u32>, bool), String> {
    let mut values = Vec::new();
    let any = text == "*";
    for part in text.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => {
                let step: u32 = step.parse().map_err(|_| format!("{name}: '{step}' is not a step"))?;
                if step == 0 {
                    return Err(format!("{name}: a step of 0"));
                }
                (range, step)
            }
            None => (part, 1),
        };
        let (start, end) = if range == "*" {
            (low, high)
        } else if let Some((a, b)) = range.split_once('-') {
            (number(a, name)?, number(b, name)?)
        } else {
            let n = number(range, name)?;
            // `5/10` means from 5 to the end of the field, as in Vixie cron.
            (n, if part.contains('/') { high } else { n })
        };
        if start < low || end > high || start > end {
            return Err(format!("{name}: '{part}' is outside {low}-{high}"));
        }
        values.extend((start..=end).step_by(step as usize));
    }
    values.sort_unstable();
    values.dedup();
    Ok((values, any))
}

fn number(text: &str, name: &str) -> Result<u32, String> {
    text.trim().parse().map_err(|_| format!("{name}: '{text}' is not a number"))
}

impl Cron {
    pub fn parse(expression: &str) -> Result<Self, String> {
        let fields: Vec<&str> = expression.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(format!(
                "'{expression}' needs five fields: minute hour day-of-month month day-of-week (for example \"0 3 * * *\")"
            ));
        }
        let (minutes, _) = field(fields[0], 0, 59, "minute")?;
        let (hours, _) = field(fields[1], 0, 23, "hour")?;
        let (days, days_any) = field(fields[2], 1, 31, "day-of-month")?;
        let (months, _) = field(fields[3], 1, 12, "month")?;
        let (mut weekdays, weekdays_any) = field(fields[4], 0, 7, "day-of-week")?;
        for day in &mut weekdays {
            *day %= 7;
        }
        weekdays.sort_unstable();
        weekdays.dedup();
        let cron = Cron { minutes, hours, days, months, weekdays, days_any, weekdays_any };
        let first = cron.next_after(Utc::now(), 0).ok_or("that schedule never runs")?;
        let second = cron.next_after(first, 0).ok_or("that schedule never runs")?;
        if (second - first).num_minutes() < MIN_INTERVAL_MINUTES {
            return Err(format!("that runs every {} minutes; the shortest allowed interval is {MIN_INTERVAL_MINUTES}", (second - first).num_minutes()));
        }
        Ok(cron)
    }

    fn day_matches(&self, date: NaiveDate) -> bool {
        if !self.months.contains(&date.month()) {
            return false;
        }
        let day = self.days.contains(&date.day());
        let weekday = self.weekdays.contains(&date.weekday().num_days_from_sunday());
        match (self.days_any, self.weekdays_any) {
            (true, true) => true,
            (false, true) => day,
            (true, false) => weekday,
            (false, false) => day || weekday,
        }
    }

    /// The first run strictly after `from`, for wall-clock times `utc_offset_minutes` east of UTC.
    pub fn next_after(&self, from: DateTime<Utc>, utc_offset_minutes: i32) -> Option<DateTime<Utc>> {
        let offset = Duration::minutes(utc_offset_minutes as i64);
        let local: NaiveDateTime = (from + offset).naive_utc();
        let mut date = local.date();
        for _ in 0..(366 * 5) {
            if self.day_matches(date) {
                for &hour in &self.hours {
                    for &minute in &self.minutes {
                        let candidate = date.and_hms_opt(hour, minute, 0)?;
                        if candidate > local.with_second(0)?.with_nanosecond(0)? {
                            return Some(DateTime::<Utc>::from_naive_utc_and_offset(candidate, Utc) - offset);
                        }
                    }
                }
            }
            date = date.succ_opt()?;
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn finds_the_next_daily_run() {
        let cron = Cron::parse("30 3 * * *").unwrap();
        assert_eq!(cron.next_after(at("2026-12-26T00:00:00Z"), 0), Some(at("2026-12-26T03:30:00Z")));
        assert_eq!(cron.next_after(at("2026-12-26T03:30:00Z"), 0), Some(at("2026-12-27T03:30:00Z")));
    }

    #[test]
    fn the_offset_moves_the_wall_clock() {
        let cron = Cron::parse("0 8 * * *").unwrap();
        // 08:00 at UTC+1 is 07:00 UTC.
        assert_eq!(cron.next_after(at("2026-12-26T00:00:00Z"), 60), Some(at("2026-12-26T07:00:00Z")));
    }

    #[test]
    fn steps_lists_ranges_and_weekdays() {
        let cron = Cron::parse("*/15 9-10 * * 1,5").unwrap();
        // 2026-12-26 is a Saturday; the next Friday or Monday is the 28th.
        assert_eq!(cron.next_after(at("2026-12-26T00:00:00Z"), 0), Some(at("2026-12-28T09:00:00Z")));
        assert_eq!(cron.next_after(at("2026-12-28T09:00:00Z"), 0), Some(at("2026-12-28T09:15:00Z")));
        assert_eq!(Cron::parse("0 0 * * 7").unwrap(), Cron::parse("0 0 * * 0").unwrap());
    }

    #[test]
    fn day_of_month_or_weekday_when_both_are_set() {
        let cron = Cron::parse("0 0 1 * 1").unwrap();
        assert_eq!(cron.next_after(at("2026-12-26T00:00:00Z"), 0), Some(at("2026-12-28T00:00:00Z")));
        assert_eq!(cron.next_after(at("2026-12-28T00:00:00Z"), 0), Some(at("2027-01-01T00:00:00Z")));
    }

    #[test]
    fn rejects_bad_and_too_frequent_schedules() {
        for bad in ["", "* * * *", "61 * * * *", "* 24 * * *", "0 0 32 * *", "*/0 * * * *", "a * * * *", "5-1 * * * *"] {
            assert!(Cron::parse(bad).is_err(), "{bad}");
        }
        assert!(Cron::parse("* * * * *").is_err());
        assert!(Cron::parse("*/5 * * * *").is_err());
        assert!(Cron::parse("*/10 * * * *").is_ok());
        assert!(Cron::parse("0 0 31 2 *").is_err(), "February 31st never comes");
    }
}
