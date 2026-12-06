package bumper

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lumi-devs/disboard-autobump/internal/config"
	"github.com/lumi-devs/disboard-autobump/internal/discord"
	"github.com/lumi-devs/disboard-autobump/internal/scheduler"
	"github.com/lumi-devs/disboard-autobump/internal/state"
	"github.com/lumi-devs/disboard-autobump/internal/webhook"
)

const (
	baseRetryDelay = 15 * time.Second
	maxRetryDelay  = 15 * time.Minute
	cooldownBuffer = 60 * time.Second
	resumeMinDelay = 2 * time.Second
)

var (
	promoSplitRe = regexp.MustCompile(`(?i)\n\s*\*\*Bump sooner with DISBOARD Pro\.`)
	cooldownRe   = regexp.MustCompile(`(?i)please wait another\s+(\d+)\s+minute`)
)

type Transport interface {
	IsConnected() bool
	TriggerBump(ctx context.Context, channelID, botID string) (string, *discord.Message, error)
}

type channelSlot struct {
	timer    *time.Timer
	nextBump time.Time
	failures int
	running  bool
}

type Runner struct {
	transport Transport
	cfg       config.Config
	store     *state.Store
	logger    *slog.Logger
	http      *http.Client
	rng       func() float64

	mu     sync.Mutex
	ctx    context.Context
	cancel context.CancelFunc
	status string // "running" | "paused" | "stopped"
	slots  map[string]*channelSlot
}

func NewRunner(t Transport, cfg config.Config, store *state.Store, logger *slog.Logger, rng func() float64) *Runner {
	slots := make(map[string]*channelSlot, len(cfg.ChannelIDs))
	for _, id := range cfg.ChannelIDs {
		slots[id] = &channelSlot{}
	}
	return &Runner{
		transport: t,
		cfg:       cfg,
		store:     store,
		logger:    logger,
		http:      &http.Client{Timeout: 10 * time.Second},
		rng:       rng,
		status:    "stopped",
		slots:     slots,
	}
}

func (r *Runner) Start(parent context.Context) {
	r.mu.Lock()
	r.ctx, r.cancel = context.WithCancel(parent)
	r.status = "running"
	r.mu.Unlock()

	r.logger.Info("starting per-channel autobump scheduler", "channels", r.cfg.ChannelIDs)
	now := time.Now()
	for _, id := range r.cfg.ChannelIDs {
		delay := time.Duration(0)
		if r.store != nil {
			if saved, ok := r.store.GetNextBump(id); ok && saved.After(now) {
				delay = saved.Sub(now)
				r.logger.Info("restored active cooldown from state", "channelId", id, "in", scheduler.FormatDuration(delay))
			}
		}
		r.scheduleChannel(id, delay)
	}
}

func (r *Runner) Pause() {
	r.mu.Lock()
	if r.status != "running" {
		r.mu.Unlock()
		return
	}
	r.status = "paused"
	for _, s := range r.slots {
		if s.timer != nil {
			s.timer.Stop()
			s.timer = nil
		}
	}
	r.mu.Unlock()
	r.logger.Warn("paused bump timers while Discord Gateway is disconnected")
}

func (r *Runner) Resume() {
	r.mu.Lock()
	if r.status != "paused" {
		r.mu.Unlock()
		return
	}
	r.status = "running"
	now := time.Now()
	delays := make(map[string]time.Duration, len(r.slots))
	for id, s := range r.slots {
		d := resumeMinDelay
		if !s.nextBump.IsZero() {
			if rem := s.nextBump.Sub(now); rem > d {
				d = rem
			}
		}
		delays[id] = d
	}
	r.mu.Unlock()

	r.logger.Info("resuming per-channel bump timers after Gateway reconnect")
	for id, d := range delays {
		r.scheduleChannel(id, d)
	}
}

func (r *Runner) Stop() {
	r.mu.Lock()
	r.status = "stopped"
	if r.cancel != nil {
		r.cancel()
	}
	for _, s := range r.slots {
		if s.timer != nil {
			s.timer.Stop()
			s.timer = nil
		}
	}
	r.mu.Unlock()
	r.logger.Info("autobump scheduler stopped")
}

func (r *Runner) scheduleChannel(channelID string, delay time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.status != "running" {
		return
	}
	s, ok := r.slots[channelID]
	if !ok {
		return
	}
	if s.timer != nil {
		s.timer.Stop()
	}
	s.nextBump = time.Now().Add(delay)
	s.timer = time.AfterFunc(delay, func() { r.tickChannel(channelID) })
}

func (r *Runner) tickChannel(channelID string) {
	r.mu.Lock()
	if r.status != "running" {
		r.mu.Unlock()
		return
	}
	s, ok := r.slots[channelID]
	if !ok || s.running {
		r.mu.Unlock()
		return
	}
	s.running = true
	ctx := r.ctx
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		if slot, exists := r.slots[channelID]; exists {
			slot.running = false
		}
		r.mu.Unlock()
	}()

	delay, paused := r.BumpChannel(ctx, channelID)
	if paused {
		return
	}
	if r.store != nil {
		r.store.SetNextBump(channelID, time.Now().Add(delay))
	}
	r.logger.Info("next bump scheduled", "channelId", channelID, "in", scheduler.FormatDuration(delay))
	r.scheduleChannel(channelID, delay)
}

func (r *Runner) BumpChannel(ctx context.Context, channelID string) (time.Duration, bool) {
	if !r.transport.IsConnected() {
		return 0, true
	}

	channelName, msg, err := r.transport.TriggerBump(ctx, channelID, r.cfg.DisboardBotID)
	if err != nil {
		if errors.Is(err, discord.ErrGatewayDisconnected) || ctx.Err() != nil {
			return 0, true
		}
		return r.handleError(ctx, channelID, err), false
	}

	r.mu.Lock()
	if s, ok := r.slots[channelID]; ok {
		s.failures = 0
	}
	r.mu.Unlock()

	reply := ExtractDisboardReply(msg)
	if waitMin, ok := ParseCooldownMinutes(reply); ok {
		delay := time.Duration(waitMin)*time.Minute + cooldownBuffer
		r.logger.Warn("disboard bump is on cooldown", "channelId", channelID, "channelName", channelName, "waitMinutes", waitMin)
		webhook.Send(ctx, r.http, r.cfg.WebhookURL, webhook.Notification{
			Title:       "Disboard Bump On Cooldown",
			Description: "Disboard reported a cooldown in <#" + channelID + "> (" + strconv.Itoa(waitMin) + "m remaining).",
			Color:       webhook.ColorInfo,
		}, r.logger)
		return delay, false
	}

	delay := scheduler.CalculateCooldown(r.cfg.CooldownMin, r.cfg.CooldownMax, r.cfg.CooldownFixed, r.rng)
	r.logger.Info("bump command sent successfully", "channelId", channelID, "channelName", channelName)
	webhook.Send(ctx, r.http, r.cfg.WebhookURL, webhook.Notification{
		Title:       "Disboard Bump Sent",
		Description: "Triggered `/bump` in <#" + channelID + ">.",
		Color:       webhook.ColorSuccess,
	}, r.logger)
	return delay, false
}

func (r *Runner) handleError(ctx context.Context, channelID string, err error) time.Duration {
	r.mu.Lock()
	s := r.slots[channelID]
	failures := 1
	if s != nil {
		s.failures++
		failures = s.failures
	}
	r.mu.Unlock()

	backoff := min(baseRetryDelay*time.Duration(1<<min(failures-1, 10)), maxRetryDelay)
	var rl *discord.RateLimitError
	if errors.As(err, &rl) {
		backoff = rl.RetryAfter
	}

	r.logger.Error("error executing /bump", "channelId", channelID, "failures", failures, "error", err)
	webhook.Send(ctx, r.http, r.cfg.WebhookURL, webhook.Notification{
		Title:       "Disboard Bump Failed",
		Description: "Failed to trigger `/bump` in <#" + channelID + ">: " + err.Error(),
		Color:       webhook.ColorError,
	}, r.logger)
	return backoff
}

func ExtractDisboardReply(msg *discord.Message) string {
	if msg == nil {
		return ""
	}
	var parts []string
	if t := stripPromo(msg.Content); t != "" {
		parts = append(parts, t)
	}
	for _, e := range msg.Embeds {
		if t := stripPromo(e.Description); t != "" {
			parts = append(parts, t)
		} else if t := strings.TrimSpace(e.Title); t != "" {
			parts = append(parts, t)
		}
	}
	return strings.Join(parts, " — ")
}

func ParseCooldownMinutes(reply string) (int, bool) {
	m := cooldownRe.FindStringSubmatch(reply)
	if len(m) < 2 {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

func stripPromo(s string) string {
	return strings.TrimSpace(promoSplitRe.Split(s, 2)[0])
}
