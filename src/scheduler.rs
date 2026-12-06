use std::time::Duration;

/// Exact Beta(2, 2) sample via median of 3 Uniform(0, 1) draws.
pub fn sample_beta_2_2<F: FnMut() -> f64>(rng: &mut F) -> f64 {
    let mut s = [rng(), rng(), rng()];
    s.sort_by(|a, b| a.total_cmp(b));
    s[1]
}

pub fn calculate_cooldown<F: FnMut() -> f64>(
    min_hours: f64,
    max_hours: f64,
    fixed_hours: f64,
    rng: &mut F,
) -> Duration {
    if min_hours > 0.0 && max_hours > 0.0 {
        let min_ms = (min_hours * 3_600_000.0).round();
        let max_ms = (max_hours * 3_600_000.0).round();
        if min_ms >= max_ms {
            return Duration::from_millis(min_ms as u64);
        }
        let roll = sample_beta_2_2(rng);
        let delay = (min_ms + (roll * (max_ms - min_ms)).round()).min(max_ms);
        return Duration::from_millis(delay as u64);
    }
    let hours = if fixed_hours > 0.0 { fixed_hours } else { 2.0 };
    Duration::from_millis((hours * 3_600_000.0).round() as u64)
}

pub fn format_duration(d: Duration) -> String {
    let total = d.as_secs_f64().round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let s = total % 60;

    let mut parts = Vec::with_capacity(3);
    if h > 0 {
        parts.push(format!("{h}h"));
    }
    if m > 0 || h > 0 {
        parts.push(format!("{m}m"));
    }
    parts.push(format!("{s}s"));
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beta_median_works() {
        let vals = [0.9, 0.2, 0.55];
        let mut i = 0;
        let mut rng = || {
            let v = vals[i];
            i += 1;
            v
        };
        assert_eq!(sample_beta_2_2(&mut rng), 0.55);
    }

    #[test]
    fn cooldown_bounds_and_format() {
        let min_d = calculate_cooldown(2.0, 5.0, 0.0, &mut || 0.0);
        let max_d = calculate_cooldown(2.0, 5.0, 0.0, &mut || 1.0);
        assert_eq!(min_d, Duration::from_secs(7200));
        assert_eq!(max_d, Duration::from_secs(18000));
        assert_eq!(
            calculate_cooldown(0.0, 0.0, 2.5, &mut || 0.5),
            Duration::from_secs(9000)
        );
        assert_eq!(format_duration(Duration::from_secs(7325)), "2h 2m 5s");
        assert_eq!(format_duration(Duration::ZERO), "0s");
    }
}
