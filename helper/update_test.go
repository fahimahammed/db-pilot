package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// withVersions adds tested versions for one test.
func withVersions(t *testing.T, versions ...string) {
	for _, v := range versions {
		testedVersions[v] = []pkg{{"percona-server-mongodb-server", v + ".noble"}, {"percona-server-mongodb-tools", "100.20.1-2.noble"}}
	}
	t.Cleanup(func() {
		for _, v := range versions {
			delete(testedVersions, v)
		}
	})
}

func TestPatchUpdate(t *testing.T) {
	withVersions(t, "8.0.41-18", "8.2.1-1", "8.0.39-16")
	s := newServer(t)
	s.must("mongodb.install", "a", map[string]string{"version": "8.0.40-17"})
	s.active["mongod.service"] = "active"
	s.ran = nil
	s.must("mongodb.install", "b", map[string]string{"version": "8.0.41-18"})
	if !s.did("--allow-change-held-packages") || !s.did("percona-server-mongodb-server=8.0.41-18.noble") {
		t.Errorf("ran %v", s.ran)
	}
	if s.did("systemctl stop mongod") || s.did("systemctl restart") {
		t.Error("the install stopped MongoDB. Only configure may restart it")
	}
	if !s.exists(stateDir + "/restart-needed") {
		t.Error("the next configure would not start the new version")
	}
	// The same version again changes nothing.
	s.ran = nil
	s.must("mongodb.install", "c", map[string]string{"version": "8.0.41-18"})
	if s.did("apt-get install") {
		t.Errorf("installed again: %v", s.ran)
	}

	s.refuses("mongodb.install", map[string]string{"version": "8.0.39-16"}, "older than 8.0.41-18")
	s.refuses("mongodb.install", map[string]string{"version": "8.2.1-1"}, "8.0 to 8.2")

	s = newServer(t)
	s.install["percona-server-mongodb-server"] = "installed 7.0.12-7.noble"
	s.refuses("mongodb.install", map[string]string{"version": "8.0.40-17"}, "7.0.12-7 is installed, and it is not on the tested list")
}

func TestVersionOrder(t *testing.T) {
	for _, c := range []struct {
		a, b string
		less bool
	}{
		{"8.0.40-17", "8.0.41-18", true}, {"8.0.9-1", "8.0.10-1", true}, {"8.0.40-17", "8.0.40-18", true},
		{"8.0.41-18", "8.0.40-17", false}, {"8.0.40-17", "8.0.40-17", false},
	} {
		if got := olderThan(c.a, c.b); got != c.less {
			t.Errorf("olderThan(%s, %s) = %v", c.a, c.b, got)
		}
	}
}

func mongoLine(at time.Time, severity, msg string) string {
	return fmt.Sprintf(`{"t":{"$date":"%s"},"s":"%s","c":"REPL","id":1,"ctx":"x","msg":"%s","attr":{"a":1}}`,
		at.UTC().Format("2006-01-02T15:04:05.000+00:00"), severity, msg)
}

func TestReadLogs(t *testing.T) {
	s := newServer(t)
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	s.Now = func() time.Time { return now }
	log := strings.Join([]string{
		mongoLine(now.Add(-2*time.Hour), "I", "old news"),
		mongoLine(now.Add(-10*time.Minute), "I", "Election succeeded"),
		"not json \x1b[31m red",
		mongoLine(now.Add(-time.Minute), "W", "slow election"),
		mongoLine(now.Add(-time.Minute), "I", "connection accepted"),
	}, "\n") + "\n"
	_, _ = s.writeFile("/var/log/mongodb/mongod.log", []byte(log), 0o600, 0, 0)

	var got struct {
		Lines     []string `json:"lines"`
		Truncated bool     `json:"truncated"`
	}
	read := func(args map[string]any) {
		t.Helper()
		r := s.ask("logs.read", "l1", args)
		if !r.OK {
			t.Fatal(r.Error)
		}
		got.Lines, got.Truncated = nil, false
		data, _ := json.Marshal(r.Result)
		if err := json.Unmarshal(data, &got); err != nil {
			t.Fatal(err)
		}
	}
	read(map[string]any{"service": "mongod", "minutes": 60, "contains": "ELECTION", "lines": 100})
	if len(got.Lines) != 2 || !strings.Contains(got.Lines[0], "Election succeeded") || !strings.Contains(got.Lines[1], "W REPL slow election") {
		t.Errorf("got %q", got.Lines)
	}
	read(map[string]any{"service": "mongod", "minutes": 60, "contains": "", "lines": 1})
	if len(got.Lines) != 1 || !got.Truncated || !strings.Contains(got.Lines[0], "connection accepted") {
		t.Errorf("got %q %v", got.Lines, got.Truncated)
	}
	read(map[string]any{"service": "mongod", "minutes": 600, "contains": "red", "lines": 10})
	if len(got.Lines) != 1 || strings.ContainsRune(got.Lines[0], 0x1b) {
		t.Errorf("control characters came through: %q", got.Lines)
	}

	s.must("logs.read", "l2", map[string]any{"service": "pbm-agent", "minutes": 30, "contains": "", "lines": 10})
	if !s.did(fmt.Sprintf("journalctl --unit pbm-agent.service --since @%d --output short-iso --no-pager --quiet --lines 20000", now.Add(-30*time.Minute).Unix())) {
		t.Errorf("ran %v", s.ran)
	}

	s.refuses("logs.read", map[string]any{"service": "ssh", "minutes": 30, "contains": "", "lines": 10}, "service")
	s.refuses("logs.read", map[string]any{"service": "mongod", "minutes": 20000, "contains": "", "lines": 10}, "minutes")
	s.refuses("logs.read", map[string]any{"service": "mongod", "minutes": 30, "contains": "", "lines": 5000}, "lines")
	s.refuses("logs.read", map[string]any{"service": "mongod", "minutes": 30, "contains": strings.Repeat("a", 101), "lines": 10}, "contains")

	// Reading needs no lock, so it works while an operation runs.
	unlock, err := s.lock()
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	s.must("logs.read", "l3", map[string]any{"service": "mongod", "minutes": 30, "contains": "", "lines": 10})
}
