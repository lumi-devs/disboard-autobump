package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

const DefaultDisboardBotID = "302050872383242240"

var snowflakeRe = regexp.MustCompile(`^\d{17,20}$`)

type Config struct {
	Token         string
	ChannelIDs    []string
	CooldownMin   float64
	CooldownMax   float64
	CooldownFixed float64
	DisboardBotID string
	WebhookURL    string
	LogLevel      slog.Level
	Status        string
	CustomStatus  string
	StateFile     string
	HealthFile    string
}

type fileConfig struct {
	Token         string          `json:"token"`
	ChannelIDs    json.RawMessage `json:"channel_ids"`
	Cooldown      float64         `json:"cooldown"`
	CooldownMin   float64         `json:"cooldown_min"`
	CooldownMax   float64         `json:"cooldown_max"`
	DisboardBotID string          `json:"disboard_bot_id"`
	WebhookURL    string          `json:"webhook_url"`
	LogLevel      string          `json:"log_level"`
	Status        string          `json:"status"`
	CustomStatus  string          `json:"custom_status"`
}

func Load(configPath string, getenv func(string) string) (Config, error) {
	if configPath == "" {
		if p := strings.TrimSpace(getenv("CONFIG_PATH")); p != "" {
			configPath = p
		} else {
			configPath = "config/config.json"
		}
	}

	var fc fileConfig
	if data, err := os.ReadFile(configPath); err == nil {
		if err := json.Unmarshal(data, &fc); err != nil {
			return Config{}, fmt.Errorf("parse %s: %w", configPath, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return Config{}, fmt.Errorf("read %s: %w", configPath, err)
	}

	token := firstNonEmpty(getenv("DISCORD_TOKEN"), fc.Token)
	if token == "" || token == "PUT YOUR TOKEN HERE" {
		return Config{}, errors.New("DISCORD_TOKEN is required and must not be the placeholder")
	}

	channelIDs, err := resolveChannelIDs(getenv("CHANNEL_IDS"), fc.ChannelIDs)
	if err != nil {
		return Config{}, err
	}

	cooldownMin, cooldownMax, cooldownFixed, err := resolveCooldowns(getenv, fc)
	if err != nil {
		return Config{}, err
	}

	webhookURL := firstNonEmpty(getenv("WEBHOOK_URL"), fc.WebhookURL)
	if webhookURL != "" {
		u, err := url.ParseRequestURI(webhookURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
			return Config{}, fmt.Errorf("WEBHOOK_URL must be a valid http(s) URL")
		}
	}

	status, err := normalizeStatus(firstNonEmpty(getenv("STATUS"), fc.Status, "invisible"))
	if err != nil {
		return Config{}, err
	}

	customStatus := firstNonEmpty(getenv("CUSTOM_STATUS"), fc.CustomStatus)
	if len([]rune(customStatus)) > 128 {
		return Config{}, errors.New("CUSTOM_STATUS must be at most 128 characters")
	}

	return Config{
		Token:         token,
		ChannelIDs:    channelIDs,
		CooldownMin:   cooldownMin,
		CooldownMax:   cooldownMax,
		CooldownFixed: cooldownFixed,
		DisboardBotID: firstNonEmpty(getenv("DISBOARD_BOT_ID"), fc.DisboardBotID, DefaultDisboardBotID),
		WebhookURL:    webhookURL,
		LogLevel:      parseLogLevel(firstNonEmpty(getenv("LOG_LEVEL"), fc.LogLevel, "info")),
		Status:        status,
		CustomStatus:  customStatus,
		StateFile:     firstNonEmpty(getenv("STATE_FILE"), "/tmp/autobump-state.json"),
		HealthFile:    firstNonEmpty(getenv("HEALTH_FILE"), "/tmp/autobump-healthy"),
	}, nil
}

func resolveChannelIDs(envVal string, raw json.RawMessage) ([]string, error) {
	var ids []string
	if strings.TrimSpace(envVal) != "" {
		ids = splitCSV(envVal)
	} else if len(raw) > 0 && string(raw) != "null" {
		var list []string
		if err := json.Unmarshal(raw, &list); err == nil {
			ids = trimAll(list)
		} else {
			var single string
			if err := json.Unmarshal(raw, &single); err == nil {
				ids = splitCSV(single)
			} else {
				var num uint64
				if err := json.Unmarshal(raw, &num); err == nil {
					ids = []string{strconv.FormatUint(num, 10)}
				}
			}
		}
	}

	if len(ids) == 0 {
		return nil, errors.New("CHANNEL_IDS is required")
	}
	for _, id := range ids {
		if !snowflakeRe.MatchString(id) {
			return nil, fmt.Errorf("invalid Discord channel snowflake %q", id)
		}
	}
	return ids, nil
}

func resolveCooldowns(getenv func(string) string, fc fileConfig) (minH, maxH, fixedH float64, err error) {
	fixedH, err = envOrFileFloat(getenv("COOLDOWN"), fc.Cooldown, "COOLDOWN")
	if err != nil {
		return 0, 0, 0, err
	}
	minH, err = envOrFileFloat(getenv("COOLDOWN_MIN"), fc.CooldownMin, "COOLDOWN_MIN")
	if err != nil {
		return 0, 0, 0, err
	}
	maxH, err = envOrFileFloat(getenv("COOLDOWN_MAX"), fc.CooldownMax, "COOLDOWN_MAX")
	if err != nil {
		return 0, 0, 0, err
	}

	if fixedH == 0 && minH == 0 && maxH == 0 {
		return 2, 5, 0, nil
	}
	if minH > 0 && maxH == 0 {
		maxH = minH
	} else if maxH > 0 && minH == 0 {
		minH = maxH
	}
	if minH > 0 && maxH > 0 && minH > maxH {
		return 0, 0, 0, errors.New("cooldown_min must be <= cooldown_max")
	}
	return minH, maxH, fixedH, nil
}

func envOrFileFloat(envVal string, fileVal float64, name string) (float64, error) {
	if s := strings.TrimSpace(envVal); s != "" {
		v, err := strconv.ParseFloat(s, 64)
		if err != nil || v <= 0 {
			return 0, fmt.Errorf("%s must be a positive number, got %q", name, envVal)
		}
		return v, nil
	}
	return fileVal, nil
}

func normalizeStatus(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "online", "idle", "dnd", "invisible":
		return strings.ToLower(strings.TrimSpace(raw)), nil
	case "offline":
		return "invisible", nil
	default:
		return "", fmt.Errorf("invalid STATUS %q", raw)
	}
}

func parseLogLevel(raw string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func splitCSV(s string) []string {
	return trimAll(strings.Split(s, ","))
}

func trimAll(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if t := strings.TrimSpace(s); t != "" {
			out = append(out, t)
		}
	}
	return out
}
