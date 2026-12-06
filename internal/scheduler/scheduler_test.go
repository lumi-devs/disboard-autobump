package scheduler

import (
	"testing"
	"time"
)

func TestSampleBeta22(t *testing.T) {
	vals := []float64{0.9, 0.2, 0.55}
	i := 0
	got := SampleBeta22(func() float64 {
		v := vals[i]
		i++
		return v
	})
	if got != 0.55 {
		t.Fatalf("expected 0.55, got %v", got)
	}
}

func TestCalculateCooldown(t *testing.T) {
	minD := CalculateCooldown(2, 5, 0, func() float64 { return 0 })
	maxD := CalculateCooldown(2, 5, 0, func() float64 { return 1 })
	if minD != 2*time.Hour || maxD != 5*time.Hour {
		t.Fatalf("unexpected bounds: %v .. %v", minD, maxD)
	}

	fixed := CalculateCooldown(0, 0, 2.5, nil)
	if fixed != 150*time.Minute {
		t.Fatalf("expected 2h30m, got %v", fixed)
	}
}

func TestFormatDuration(t *testing.T) {
	if got := FormatDuration(-time.Second); got != "0s" {
		t.Fatalf("expected 0s, got %q", got)
	}
	if got := FormatDuration(2*time.Hour + 2*time.Minute + 5*time.Second); got != "2h 2m 5s" {
		t.Fatalf("expected 2h 2m 5s, got %q", got)
	}
}
