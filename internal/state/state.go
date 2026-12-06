package state

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Store persists per-channel nextBumpAt timestamps so container restarts respect active cooldowns.
type Store struct {
	mu   sync.Mutex
	path string
	data map[string]int64
}

func Load(path string) *Store {
	s := &Store{
		path: path,
		data: make(map[string]int64),
	}
	if path == "" {
		return s
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return s
	}
	var parsed map[string]int64
	if json.Unmarshal(raw, &parsed) == nil && parsed != nil {
		s.data = parsed
	}
	return s
}

func (s *Store) GetNextBump(channelID string) (time.Time, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ms, ok := s.data[channelID]
	if !ok || ms <= 0 {
		return time.Time{}, false
	}
	return time.UnixMilli(ms), true
}

func (s *Store) SetNextBump(channelID string, at time.Time) {
	s.mu.Lock()
	s.data[channelID] = at.UnixMilli()
	payload, err := json.Marshal(s.data)
	path := s.path
	s.mu.Unlock()

	if err != nil || path == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	_ = os.WriteFile(path, payload, 0o600)
}
