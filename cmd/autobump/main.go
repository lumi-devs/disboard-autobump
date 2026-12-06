package main

import (
	"context"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/lumi-devs/disboard-autobump/internal/bumper"
	"github.com/lumi-devs/disboard-autobump/internal/config"
	"github.com/lumi-devs/disboard-autobump/internal/discord"
	"github.com/lumi-devs/disboard-autobump/internal/state"
	"github.com/lumi-devs/disboard-autobump/internal/webhook"
)

func main() {
	healthcheck := flag.Bool("healthcheck", false, "verify health file freshness and exit")
	flag.Parse()

	if *healthcheck {
		path := os.Getenv("HEALTH_FILE")
		if path == "" {
			path = "/tmp/autobump-healthy"
		}
		info, err := os.Stat(path)
		if err != nil || time.Since(info.ModTime()) > 2*time.Minute {
			os.Exit(1)
		}
		os.Exit(0)
	}

	cfg, err := config.Load("", os.Getenv)
	if err != nil {
		slog.Error("invalid configuration", "error", err)
		os.Exit(1)
	}

	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: cfg.LogLevel}))
	store := state.Load(cfg.StateFile)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	touchHealth := func() {
		_ = os.WriteFile(cfg.HealthFile, []byte("ok\n"), 0o600)
	}
	clearHealth := func() {
		_ = os.Remove(cfg.HealthFile)
	}
	defer clearHealth()

	var (
		runner     *bumper.Runner
		startOnce  sync.Once
		httpClient = &http.Client{Timeout: 10 * time.Second}
	)

	client := discord.NewClient(
		cfg.Token,
		discord.Presence{Status: cfg.Status, CustomStatus: cfg.CustomStatus},
		logger,
		discord.Events{
			OnReady: func(u discord.User) {
				touchHealth()
				logger.Info("logged in", "username", u.Username, "id", u.ID, "status", cfg.Status)
				startOnce.Do(func() { runner.Start(ctx) })
				runner.Resume()
			},
			OnResumed: func() {
				touchHealth()
				logger.Info("discord gateway session resumed")
				runner.Resume()
			},
			OnHeartbeatAck: touchHealth,
			OnDisconnect: func(_ int, _ string) {
				clearHealth()
				runner.Pause()
			},
			OnFatalError: func(code int, reason string) {
				clearHealth()
				runner.Stop()
				webhook.Send(context.Background(), httpClient, cfg.WebhookURL, webhook.Notification{
					Title:       "Autobump Stopped (Fatal Gateway Error)",
					Description: "Discord Gateway closed with a fatal error: " + reason,
					Color:       webhook.ColorError,
				}, logger)
				stop()
			},
		},
	)

	runner = bumper.NewRunner(client, cfg, store, logger, nil)
	client.Run(ctx)
	runner.Stop()
}
