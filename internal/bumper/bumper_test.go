package bumper

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumi-devs/disboard-autobump/internal/config"
	"github.com/lumi-devs/disboard-autobump/internal/discord"
)

type mockTransport struct {
	connected bool
	fn        func(ctx context.Context, channelID, botID string) (string, *discord.Message, error)
}

func (m *mockTransport) IsConnected() bool { return m.connected }
func (m *mockTransport) TriggerBump(ctx context.Context, channelID, botID string) (string, *discord.Message, error) {
	return m.fn(ctx, channelID, botID)
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func testConfig() config.Config {
	return config.Config{
		Token:         "tok",
		ChannelIDs:    []string{"1267037237242232832"},
		CooldownMin:   2,
		CooldownMax:   5,
		DisboardBotID: config.DefaultDisboardBotID,
	}
}

func TestExtractDisboardReplyAndCooldown(t *testing.T) {
	msg := &discord.Message{
		Embeds: []discord.Embed{{
			Title:       "DISBOARD",
			Description: "Please wait another 96 minutes until the server can be bumped\n\n**Bump sooner with DISBOARD Pro.**\nPromo",
		}},
	}
	reply := ExtractDisboardReply(msg)
	if reply != "Please wait another 96 minutes until the server can be bumped" {
		t.Fatalf("unexpected reply: %q", reply)
	}
	min, ok := ParseCooldownMinutes(reply)
	if !ok || min != 96 {
		t.Fatalf("expected 96 minutes, got %d (%v)", min, ok)
	}
}

func TestBumpChannelCooldownAndSuccess(t *testing.T) {
	tr := &mockTransport{
		connected: true,
		fn: func(_ context.Context, _, _ string) (string, *discord.Message, error) {
			return "bump", &discord.Message{
				Embeds: []discord.Embed{{Description: "Please wait another 84 minutes until the server can be bumped"}},
			}, nil
		},
	}
	r := NewRunner(tr, testConfig(), nil, discardLogger(), func() float64 { return 0.5 })
	delay, paused := r.BumpChannel(context.Background(), "1267037237242232832")
	if paused || delay != 85*time.Minute {
		t.Fatalf("expected 85m delay, got %v (paused=%v)", delay, paused)
	}
}

func TestBumpChannelRateLimitAndBackoff(t *testing.T) {
	tr := &mockTransport{
		connected: true,
		fn: func(_ context.Context, _, _ string) (string, *discord.Message, error) {
			return "", nil, &discord.RateLimitError{RetryAfter: 12 * time.Second}
		},
	}
	r := NewRunner(tr, testConfig(), nil, discardLogger(), nil)
	delay, _ := r.BumpChannel(context.Background(), "1267037237242232832")
	if delay != 12*time.Second {
		t.Fatalf("expected 12s rate limit delay, got %v", delay)
	}

	tr.fn = func(_ context.Context, _, _ string) (string, *discord.Message, error) {
		return "", nil, errors.New("boom")
	}
	d1, _ := r.BumpChannel(context.Background(), "1267037237242232832")
	d2, _ := r.BumpChannel(context.Background(), "1267037237242232832")
	if d1 != 30*time.Second || d2 != 60*time.Second {
		t.Fatalf("unexpected backoff progression: %v -> %v", d1, d2)
	}
}

func TestResumePreservesRemainingCooldown(t *testing.T) {
	var calls atomic.Int32
	tr := &mockTransport{
		connected: true,
		fn: func(_ context.Context, _, _ string) (string, *discord.Message, error) {
			calls.Add(1)
			return "bump", &discord.Message{Content: "Bump done!"}, nil
		},
	}
	r := NewRunner(tr, testConfig(), nil, discardLogger(), func() float64 { return 0.5 })
	r.Start(context.Background())
	defer r.Stop()

	time.Sleep(25 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("expected 1 initial bump, got %d", calls.Load())
	}

	r.Pause()
	r.Resume()
	time.Sleep(35 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("expected resume to preserve remaining cooldown, got %d calls", calls.Load())
	}
}
