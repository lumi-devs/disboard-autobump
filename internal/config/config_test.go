package config

import (
	"os"
	"path/filepath"
	"testing"
)

func envFromMap(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestLoadFromEnvDefaults(t *testing.T) {
	cfg, err := Load("/nonexistent/config.json", envFromMap(map[string]string{
		"DISCORD_TOKEN": "valid.test.token",
		"CHANNEL_IDS":   "1267037237242232832",
	}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Status != "invisible" {
		t.Fatalf("expected invisible default status, got %q", cfg.Status)
	}
	if cfg.CooldownMin != 2 || cfg.CooldownMax != 5 {
		t.Fatalf("expected 2..5 cooldown, got %v..%v", cfg.CooldownMin, cfg.CooldownMax)
	}
}

func TestLoadOfflineAliasAndCustomStatus(t *testing.T) {
	cfg, err := Load("/nonexistent/config.json", envFromMap(map[string]string{
		"DISCORD_TOKEN": "valid.test.token",
		"CHANNEL_IDS":   "1267037237242232832, 987654321098765432",
		"STATUS":        "OFFLINE",
		"CUSTOM_STATUS": "  chilling  ",
	}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Status != "invisible" {
		t.Fatalf("expected offline->invisible, got %q", cfg.Status)
	}
	if cfg.CustomStatus != "chilling" {
		t.Fatalf("expected trimmed custom status, got %q", cfg.CustomStatus)
	}
	if len(cfg.ChannelIDs) != 2 {
		t.Fatalf("expected 2 channels, got %v", cfg.ChannelIDs)
	}
}

func TestLoadFileOverride(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte(`{"token":"file.tok","channel_ids":["111111111111111111"],"cooldown_min":1,"cooldown_max":3}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := Load(path, envFromMap(map[string]string{
		"DISCORD_TOKEN": "env.tok",
	}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Token != "env.tok" {
		t.Fatalf("expected env override, got %q", cfg.Token)
	}
	if cfg.CooldownMin != 1 || cfg.CooldownMax != 3 {
		t.Fatalf("unexpected cooldowns: %v..%v", cfg.CooldownMin, cfg.CooldownMax)
	}
}

func TestLoadValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{"missing token", map[string]string{"CHANNEL_IDS": "1267037237242232832"}},
		{"placeholder token", map[string]string{"DISCORD_TOKEN": "PUT YOUR TOKEN HERE", "CHANNEL_IDS": "1267037237242232832"}},
		{"invalid snowflake", map[string]string{"DISCORD_TOKEN": "tok", "CHANNEL_IDS": "abc"}},
		{"min > max", map[string]string{"DISCORD_TOKEN": "tok", "CHANNEL_IDS": "1267037237242232832", "COOLDOWN_MIN": "5", "COOLDOWN_MAX": "2"}},
		{"bad webhook", map[string]string{"DISCORD_TOKEN": "tok", "CHANNEL_IDS": "1267037237242232832", "WEBHOOK_URL": "not-a-url"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Load("/nonexistent/config.json", envFromMap(tc.env)); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}
