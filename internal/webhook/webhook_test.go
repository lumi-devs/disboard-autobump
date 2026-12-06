package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSendComponentsV2(t *testing.T) {
	var gotQuery string
	var gotBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.RawQuery
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	Send(context.Background(), srv.Client(), srv.URL, Notification{
		Title:       "Disboard Bump Sent",
		Description: "Triggered `/bump` in <#123>.",
		Color:       ColorSuccess,
	}, logger)

	if gotQuery != "with_components=true" {
		t.Fatalf("expected with_components=true, got %q", gotQuery)
	}
	if int(gotBody["flags"].(float64)) != flagIsComponentsV2 {
		t.Fatalf("expected Components V2 flag, got %v", gotBody["flags"])
	}
}
