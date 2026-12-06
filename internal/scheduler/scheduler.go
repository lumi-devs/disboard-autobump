package scheduler

import (
	"fmt"
	"math"
	"math/rand/v2"
	"slices"
	"strings"
	"time"
)

// SampleBeta22 returns the median of 3 Uniform(0,1) draws, which has exact PDF 6x(1-x) = Beta(2,2).
func SampleBeta22(rng func() float64) float64 {
	if rng == nil {
		rng = rand.Float64
	}
	s := []float64{rng(), rng(), rng()}
	slices.Sort(s)
	return s[1]
}

// CalculateCooldown computes the next bump delay from min/max hours or a fixed cooldown.
func CalculateCooldown(minHours, maxHours, fixedHours float64, rng func() float64) time.Duration {
	if minHours > 0 && maxHours > 0 {
		minMs := math.Round(minHours * float64(time.Hour))
		maxMs := math.Round(maxHours * float64(time.Hour))
		if minMs >= maxMs {
			return time.Duration(minMs)
		}
		roll := SampleBeta22(rng)
		delay := minMs + math.Round(roll*(maxMs-minMs))
		return time.Duration(min(delay, maxMs))
	}
	if fixedHours <= 0 {
		fixedHours = 2
	}
	return time.Duration(math.Round(fixedHours * float64(time.Hour)))
}

// FormatDuration formats a duration as compact "Xh Ym Zs".
func FormatDuration(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	total := int(math.Round(d.Seconds()))
	h := total / 3600
	m := (total % 3600) / 60
	s := total % 60

	var parts []string
	if h > 0 {
		parts = append(parts, fmt.Sprintf("%dh", h))
	}
	if m > 0 || h > 0 {
		parts = append(parts, fmt.Sprintf("%dm", m))
	}
	parts = append(parts, fmt.Sprintf("%ds", s))
	return strings.Join(parts, " ")
}
