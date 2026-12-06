package discord

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"mime/multipart"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const (
	apiBase        = "https://discord.com/api/v10"
	defaultGW      = "wss://gateway.discord.gg/?v=10&encoding=json"
	discordEpochMs = int64(1420070400000)
	replyTimeout   = 12 * time.Second
	userAgent      = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

const (
	opDispatch       = 0
	opHeartbeat      = 1
	opIdentify       = 2
	opPresenceUpdate = 3
	opResume         = 6
	opReconnect      = 7
	opInvalidSession = 9
	opHello          = 10
	opHeartbeatAck   = 11
)

var (
	ErrGatewayDisconnected = errors.New("discord gateway is not connected")
)

type RateLimitError struct {
	RetryAfter time.Duration
}

func (e *RateLimitError) Error() string {
	return fmt.Sprintf("discord rate limited (retry after %s)", e.RetryAfter)
}

type Embed struct {
	Title       string `json:"title"`
	Description string `json:"description"`
}

type Message struct {
	ID        string  `json:"id"`
	ChannelID string  `json:"channel_id"`
	Nonce     any     `json:"nonce"`
	Content   string  `json:"content"`
	Embeds    []Embed `json:"embeds"`
	Author    struct {
		ID string `json:"id"`
	} `json:"author"`
}

type User struct {
	ID       string `json:"id"`
	Username string `json:"username"`
}

type Presence struct {
	Status       string
	CustomStatus string
}

type Events struct {
	OnReady        func(User)
	OnResumed      func()
	OnDisconnect   func(code int, reason string)
	OnFatalError   func(code int, reason string)
	OnHeartbeatAck func()
}

type channelInfo struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	GuildID string `json:"guild_id"`
}

type appCommand struct {
	ID            string `json:"id"`
	ApplicationID string `json:"application_id"`
	Version       string `json:"version"`
	Name          string `json:"name"`
	NameDefault   string `json:"name_default"`
	Type          int    `json:"type"`
}

type commandIndexResp struct {
	Applications []struct {
		ID    string `json:"id"`
		BotID string `json:"bot_id"`
	} `json:"applications"`
	ApplicationCommands []appCommand `json:"application_commands"`
}

type cachedCommand struct {
	AppID string
	Cmd   appCommand
}

type msgWaiter struct {
	nonce     string
	channelID string
	authorID  string
	ch        chan *Message
}

type Client struct {
	token    string
	presence Presence
	logger   *slog.Logger
	events   Events
	http     *http.Client

	mu           sync.Mutex
	conn         *websocket.Conn
	connected    bool
	sessionID    string
	resumeURL    string
	seq          *int64
	ackReceived  bool
	channelCache map[string]channelInfo
	cmdCache     map[string]cachedCommand
	waiters      map[*msgWaiter]struct{}
}

func NewClient(token string, presence Presence, logger *slog.Logger, events Events) *Client {
	return &Client{
		token:        token,
		presence:     presence,
		logger:       logger,
		events:       events,
		http:         &http.Client{Timeout: 15 * time.Second},
		channelCache: make(map[string]channelInfo),
		cmdCache:     make(map[string]cachedCommand),
		waiters:      make(map[*msgWaiter]struct{}),
	}
}

func (c *Client) IsConnected() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.connected && c.sessionID != ""
}

// Run connects to the Discord Gateway and keeps reconnecting until ctx is cancelled or a fatal close code occurs.
func (c *Client) Run(ctx context.Context) {
	attempt := 0
	for {
		if ctx.Err() != nil {
			return
		}

		c.mu.Lock()
		canResume := c.sessionID != "" && c.seq != nil
		url := defaultGW
		if canResume && c.resumeURL != "" {
			url = c.resumeURL
		}
		c.mu.Unlock()

		if !strings.Contains(url, "?") {
			url += "?v=10&encoding=json"
		}

		fatal, err := c.runSession(ctx, url, canResume)
		if ctx.Err() != nil || fatal {
			return
		}
		if err != nil {
			c.logger.Warn("gateway session ended", "error", err)
		}

		attempt++
		backoff := min(time.Duration(1<<min(attempt-1, 6))*time.Second, 60*time.Second)
		c.logger.Info("reconnecting to Discord Gateway", "in", backoff, "attempt", attempt)

		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}

func (c *Client) runSession(ctx context.Context, url string, isResume bool) (bool, error) {
	conn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return false, err
	}
	conn.SetReadLimit(8 << 20) // 8 MiB for READY payloads

	c.mu.Lock()
	c.conn = conn
	c.ackReceived = true
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		wasConnected := c.connected
		c.connected = false
		if c.conn == conn {
			c.conn = nil
		}
		c.mu.Unlock()
		_ = conn.CloseNow()
		if wasConnected && c.events.OnDisconnect != nil {
			c.events.OnDisconnect(1000, "disconnected")
		}
	}()

	hbCtx, stopHB := context.WithCancel(ctx)
	defer stopHB()

	for {
		var raw struct {
			Op int             `json:"op"`
			D  json.RawMessage `json:"d"`
			S  *int64          `json:"s"`
			T  string          `json:"t"`
		}
		if err := wsjson.Read(ctx, conn, &raw); err != nil {
			var ce websocket.CloseError
			if errors.As(err, &ce) && isFatalClose(int(ce.Code)) {
				if c.events.OnFatalError != nil {
					c.events.OnFatalError(int(ce.Code), ce.Reason)
				}
				return true, err
			}
			return false, err
		}

		if raw.S != nil {
			c.mu.Lock()
			c.seq = raw.S
			c.mu.Unlock()
		}

		switch raw.Op {
		case opHello:
			var hello struct {
				HeartbeatInterval int `json:"heartbeat_interval"`
			}
			if err := json.Unmarshal(raw.D, &hello); err != nil {
				return false, err
			}
			go c.heartbeatLoop(hbCtx, conn, time.Duration(hello.HeartbeatInterval)*time.Millisecond)
			if isResume {
				if err := c.sendResume(ctx, conn); err != nil {
					return false, err
				}
			} else {
				if err := c.sendIdentify(ctx, conn); err != nil {
					return false, err
				}
			}
		case opHeartbeatAck:
			c.mu.Lock()
			c.ackReceived = true
			c.mu.Unlock()
			if c.events.OnHeartbeatAck != nil {
				c.events.OnHeartbeatAck()
			}
		case opHeartbeat:
			_ = c.sendHeartbeat(ctx, conn)
		case opReconnect:
			c.logger.Info("gateway requested reconnect (OP 7)")
			return false, nil
		case opInvalidSession:
			var resumable bool
			_ = json.Unmarshal(raw.D, &resumable)
			c.logger.Warn("gateway invalid session (OP 9)", "resumable", resumable)
			if !resumable {
				c.mu.Lock()
				c.sessionID = ""
				c.seq = nil
				c.resumeURL = ""
				c.mu.Unlock()
			}
			return false, nil
		case opDispatch:
			c.handleDispatch(ctx, conn, raw.T, raw.D)
		}
	}
}

func (c *Client) heartbeatLoop(ctx context.Context, conn *websocket.Conn, interval time.Duration) {
	jitter := time.Duration(rand.Float64() * float64(interval))
	select {
	case <-ctx.Done():
		return
	case <-time.After(jitter):
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		c.mu.Lock()
		acked := c.ackReceived
		c.ackReceived = false
		c.mu.Unlock()

		if !acked {
			c.logger.Warn("missed gateway heartbeat ACK; reconnecting")
			_ = conn.Close(4000, "missed heartbeat ACK")
			return
		}
		if err := c.sendHeartbeat(ctx, conn); err != nil {
			return
		}

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (c *Client) sendHeartbeat(ctx context.Context, conn *websocket.Conn) error {
	c.mu.Lock()
	seq := c.seq
	c.mu.Unlock()
	return wsjson.Write(ctx, conn, map[string]any{"op": opHeartbeat, "d": seq})
}

func (c *Client) sendIdentify(ctx context.Context, conn *websocket.Conn) error {
	return wsjson.Write(ctx, conn, map[string]any{
		"op": opIdentify,
		"d": map[string]any{
			"token":        c.token,
			"capabilities": 16381,
			"properties": map[string]string{
				"os":      "Linux",
				"browser": "Chrome",
				"device":  "",
			},
			"presence":     c.presencePayload(),
			"compress":     false,
			"client_state": map[string]any{"guild_versions": map[string]any{}},
		},
	})
}

func (c *Client) sendResume(ctx context.Context, conn *websocket.Conn) error {
	c.mu.Lock()
	sid, seq := c.sessionID, c.seq
	c.mu.Unlock()
	return wsjson.Write(ctx, conn, map[string]any{
		"op": opResume,
		"d": map[string]any{
			"token":      c.token,
			"session_id": sid,
			"seq":        seq,
		},
	})
}

func (c *Client) presencePayload() map[string]any {
	status := c.presence.Status
	if status == "" {
		status = "invisible"
	}
	activities := []map[string]any{}
	if c.presence.CustomStatus != "" {
		activities = append(activities, map[string]any{
			"name":  "Custom Status",
			"type":  4,
			"state": c.presence.CustomStatus,
		})
	}
	return map[string]any{
		"status":     status,
		"since":      0,
		"activities": activities,
		"afk":        status == "idle",
	}
}

func (c *Client) UpdatePresence(ctx context.Context) {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn != nil {
		_ = wsjson.Write(ctx, conn, map[string]any{
			"op": opPresenceUpdate,
			"d":  c.presencePayload(),
		})
	}
}

func (c *Client) handleDispatch(ctx context.Context, conn *websocket.Conn, event string, data json.RawMessage) {
	switch event {
	case "READY":
		var ready struct {
			User      User   `json:"user"`
			SessionID string `json:"session_id"`
			ResumeURL string `json:"resume_gateway_url"`
		}
		if json.Unmarshal(data, &ready) != nil {
			return
		}
		c.mu.Lock()
		c.sessionID = ready.SessionID
		c.resumeURL = ready.ResumeURL
		c.connected = true
		c.mu.Unlock()
		_ = wsjson.Write(ctx, conn, map[string]any{"op": opPresenceUpdate, "d": c.presencePayload()})
		if c.events.OnReady != nil {
			c.events.OnReady(ready.User)
		}
	case "RESUMED":
		c.mu.Lock()
		c.connected = true
		c.mu.Unlock()
		_ = wsjson.Write(ctx, conn, map[string]any{"op": opPresenceUpdate, "d": c.presencePayload()})
		if c.events.OnResumed != nil {
			c.events.OnResumed()
		}
	case "MESSAGE_CREATE":
		var msg Message
		if json.Unmarshal(data, &msg) != nil {
			return
		}
		c.resolveWaiters(&msg)
	}
}

func (c *Client) resolveWaiters(msg *Message) {
	nonceStr := ""
	switch v := msg.Nonce.(type) {
	case string:
		nonceStr = v
	case float64:
		nonceStr = strconv.FormatInt(int64(v), 10)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	for w := range c.waiters {
		if (nonceStr != "" && nonceStr == w.nonce) || (msg.ChannelID == w.channelID && msg.Author.ID == w.authorID) {
			delete(c.waiters, w)
			select {
			case w.ch <- msg:
			default:
			}
		}
	}
}

func (c *Client) TriggerBump(ctx context.Context, channelID, botID string) (string, *Message, error) {
	c.mu.Lock()
	connected, sessionID := c.connected, c.sessionID
	c.mu.Unlock()
	if !connected || sessionID == "" {
		return "", nil, ErrGatewayDisconnected
	}

	ch, err := c.getChannel(ctx, channelID)
	if err != nil {
		return "", nil, err
	}
	entry, err := c.findBumpCommand(ctx, channelID, ch.GuildID, botID)
	if err != nil {
		return ch.Name, nil, err
	}

	nonce := generateNonce()
	w := &msgWaiter{nonce: nonce, channelID: channelID, authorID: botID, ch: make(chan *Message, 1)}
	c.mu.Lock()
	c.waiters[w] = struct{}{}
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.waiters, w)
		c.mu.Unlock()
	}()

	if err := c.postInteraction(ctx, sessionID, channelID, ch.GuildID, entry, nonce); err != nil {
		return ch.Name, nil, err
	}

	select {
	case msg := <-w.ch:
		return ch.Name, msg, nil
	case <-time.After(replyTimeout):
		return ch.Name, nil, nil
	case <-ctx.Done():
		return ch.Name, nil, ctx.Err()
	}
}

func (c *Client) getChannel(ctx context.Context, channelID string) (channelInfo, error) {
	c.mu.Lock()
	if cached, ok := c.channelCache[channelID]; ok {
		c.mu.Unlock()
		return cached, nil
	}
	c.mu.Unlock()

	var info channelInfo
	if err := c.restJSON(ctx, http.MethodGet, "/channels/"+channelID, &info); err != nil {
		return channelInfo{}, err
	}
	c.mu.Lock()
	c.channelCache[channelID] = info
	c.mu.Unlock()
	return info, nil
}

func (c *Client) findBumpCommand(ctx context.Context, channelID, guildID, botID string) (cachedCommand, error) {
	key := channelID + ":" + botID
	if guildID != "" {
		key = guildID + ":" + botID
	}

	c.mu.Lock()
	if cached, ok := c.cmdCache[key]; ok {
		c.mu.Unlock()
		return cached, nil
	}
	c.mu.Unlock()

	path := "/channels/" + channelID + "/application-command-index"
	if guildID != "" {
		path = "/guilds/" + guildID + "/application-command-index"
	}

	var idx commandIndexResp
	if err := c.restJSON(ctx, http.MethodGet, path, &idx); err != nil {
		return cachedCommand{}, err
	}

	appID := botID
	for _, app := range idx.Applications {
		if app.ID == botID || app.BotID == botID {
			appID = app.ID
			break
		}
	}

	for _, cmd := range idx.ApplicationCommands {
		if cmd.ApplicationID == appID && (cmd.Name == "bump" || cmd.NameDefault == "bump") {
			entry := cachedCommand{AppID: appID, Cmd: cmd}
			c.mu.Lock()
			c.cmdCache[key] = entry
			c.mu.Unlock()
			return entry, nil
		}
	}
	return cachedCommand{}, fmt.Errorf("'/bump' command for bot %s not found in channel %s", botID, channelID)
}

func (c *Client) postInteraction(ctx context.Context, sessionID, channelID, guildID string, entry cachedCommand, nonce string) error {
	name := entry.Cmd.NameDefault
	if name == "" {
		name = entry.Cmd.Name
	}
	cmdType := entry.Cmd.Type
	if cmdType == 0 {
		cmdType = 1
	}

	payload := map[string]any{
		"type":           2,
		"application_id": entry.AppID,
		"guild_id":       guildID,
		"channel_id":     channelID,
		"session_id":     sessionID,
		"data": map[string]any{
			"version":     entry.Cmd.Version,
			"id":          entry.Cmd.ID,
			"name":        name,
			"type":        cmdType,
			"options":     []any{},
			"attachments": []any{},
		},
		"nonce": nonce,
	}

	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("payload_json", string(raw)); err != nil {
		return err
	}
	if err := mw.Close(); err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiBase+"/interactions", &body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", c.token)
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	return c.doRequest(req, nil)
}

func (c *Client) restJSON(ctx context.Context, method, path string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, method, apiBase+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", c.token)
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Content-Type", "application/json")
	return c.doRequest(req, dst)
}

func (c *Client) doRequest(req *http.Request, dst any) error {
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusTooManyRequests {
		var rl struct {
			RetryAfter float64 `json:"retry_after"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&rl)
		if rl.RetryAfter <= 0 {
			if h, err := strconv.ParseFloat(resp.Header.Get("Retry-After"), 64); err == nil {
				rl.RetryAfter = h
			}
		}
		if rl.RetryAfter <= 0 {
			rl.RetryAfter = 15
		}
		return &RateLimitError{RetryAfter: time.Duration(rl.RetryAfter * float64(time.Second))}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		return fmt.Errorf("discord REST %d on %s: %s", resp.StatusCode, req.URL.Path, string(b))
	}

	if dst == nil || resp.StatusCode == http.StatusNoContent {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(dst)
}

func generateNonce() string {
	ts := time.Now().UnixMilli() - discordEpochMs
	return strconv.FormatInt((ts<<22)|rand.Int64N(4096), 10)
}

func isFatalClose(code int) bool {
	switch code {
	case 4004, 4010, 4011, 4013, 4014:
		return true
	default:
		return false
	}
}
