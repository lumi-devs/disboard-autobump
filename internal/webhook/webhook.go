package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"time"
)

const (
	ColorSuccess = 0x2EA043
	ColorError   = 0xD1242F
	ColorInfo    = 0x1F6FEB

	flagIsComponentsV2 = 1 << 15
	componentText      = 10
	componentSeparator = 14
	componentContainer = 17
)

type Notification struct {
	Title       string
	Description string
	Color       int
}

func buildURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("with_components", "true")
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// Send posts a Discord Components V2 container notification to webhookURL.
func Send(ctx context.Context, client *http.Client, webhookURL string, n Notification, logger *slog.Logger) {
	if webhookURL == "" {
		return
	}
	if client == nil {
		client = http.DefaultClient
	}

	target, err := buildURL(webhookURL)
	if err != nil {
		logger.Warn("invalid webhook URL", "error", err)
		return
	}

	payload := map[string]any{
		"flags": flagIsComponentsV2,
		"components": []map[string]any{
			{
				"type":         componentContainer,
				"accent_color": n.Color,
				"components": []map[string]any{
					{
						"type":    componentText,
						"content": fmt.Sprintf("### %s\n%s", n.Title, n.Description),
					},
					{
						"type":    componentSeparator,
						"divider": false,
						"spacing": 1,
					},
					{
						"type":    componentText,
						"content": fmt.Sprintf("-# <t:%d:R>", time.Now().Unix()),
					},
				},
			},
		},
	}

	body, err := json.Marshal(payload)
	if err != nil {
		logger.Warn("failed to marshal webhook payload", "error", err)
		return
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		logger.Warn("failed to create webhook request", "error", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		logger.Warn("webhook request failed", "error", err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		logger.Warn("webhook returned non-2xx status", "status", resp.StatusCode)
	}
}
