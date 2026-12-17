package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
	"unicode"
)

const (
	maxLogLines   = 2000
	maxLogMinutes = 7 * 24 * 60
	maxLineLength = 2000
	// The newest part of the MongoDB log that is searched.
	logWindow = 16 * 1024 * 1024
	// About as much as dbpilot reads in one answer.
	maxLogAnswer = 1024 * 1024
)

type logRequest struct {
	Service  string `json:"service"`
	Minutes  int    `json:"minutes"`
	Contains string `json:"contains"`
	Lines    int    `json:"lines"`
}

type logAnswer struct {
	Lines []string `json:"lines"`
	// More lines matched than were returned. The newest ones are returned.
	Truncated bool `json:"truncated"`
}

func readLogs(s *System, c *call) (any, error) {
	var args logRequest
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	switch {
	case args.Service != "mongod" && args.Service != "pbm-agent":
		return nil, errors.New("service must be mongod or pbm-agent")
	case args.Minutes < 1 || args.Minutes > maxLogMinutes:
		return nil, fmt.Errorf("minutes must be from 1 to %d", maxLogMinutes)
	case args.Lines < 1 || args.Lines > maxLogLines:
		return nil, fmt.Errorf("lines must be from 1 to %d", maxLogLines)
	case len(args.Contains) > 100:
		return nil, errors.New("contains can have at most 100 characters")
	}
	since := s.Now().Add(-time.Duration(args.Minutes) * time.Minute)
	var lines []string
	var err error
	if args.Service == "mongod" {
		lines, err = s.mongoLog(since)
	} else {
		lines, err = s.journal("pbm-agent.service", since)
	}
	if err != nil {
		return nil, err
	}
	return filterLines(lines, args.Contains, args.Lines), nil
}

// mongoLog reads the newest part of MongoDB's log as readable lines.
func (s *System) mongoLog(since time.Time) ([]string, error) {
	f, err := os.Open(s.path("/var/log/mongodb/mongod.log"))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if info, err := f.Stat(); err == nil && info.Size() > logWindow {
		_, _ = f.Seek(-logWindow, io.SeekEnd)
	}
	data, err := io.ReadAll(io.LimitReader(f, logWindow))
	if err != nil {
		return nil, err
	}
	var lines []string
	for _, raw := range strings.Split(string(data), "\n") {
		if raw == "" {
			continue
		}
		var entry struct {
			Time struct {
				Date string `json:"$date"`
			} `json:"t"`
			Severity  string          `json:"s"`
			Component string          `json:"c"`
			Message   string          `json:"msg"`
			Attr      json.RawMessage `json:"attr"`
		}
		if json.Unmarshal([]byte(raw), &entry) != nil {
			// A line that MongoDB did not write as JSON is shown as it is.
			lines = append(lines, raw)
			continue
		}
		at, err := time.Parse("2006-01-02T15:04:05.000-07:00", entry.Time.Date)
		if err == nil && at.Before(since) {
			continue
		}
		line := fmt.Sprintf("%s %s %s %s", entry.Time.Date, entry.Severity, entry.Component, entry.Message)
		if len(entry.Attr) > 0 {
			line += " " + string(entry.Attr)
		}
		lines = append(lines, line)
	}
	return lines, nil
}

func (s *System) journal(unit string, since time.Time) ([]string, error) {
	out, err := s.run(time.Minute, "journalctl", "--unit", unit, "--since", fmt.Sprintf("@%d", since.Unix()),
		"--output", "short-iso", "--no-pager", "--quiet", "--lines", "20000")
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimRight(out, "\n"), "\n"), nil
}

// filterLines keeps the newest matching lines, as plain text that a terminal or a page cannot misread.
func filterLines(lines []string, contains string, limit int) logAnswer {
	wanted := strings.ToLower(contains)
	var found []string
	for _, line := range lines {
		if line == "" || !strings.Contains(strings.ToLower(line), wanted) {
			continue
		}
		found = append(found, clean(line))
	}
	answer := logAnswer{Lines: []string{}}
	if len(found) > limit {
		found, answer.Truncated = found[len(found)-limit:], true
	}
	size := 0
	for i := len(found) - 1; i >= 0; i-- {
		if size += len(found[i]); size > maxLogAnswer {
			found, answer.Truncated = found[i+1:], true
			break
		}
	}
	answer.Lines = append(answer.Lines, found...)
	return answer
}

func clean(line string) string {
	line = strings.Map(func(r rune) rune {
		if r == '\t' {
			return ' '
		}
		if unicode.IsControl(r) || r == unicode.ReplacementChar {
			return -1
		}
		return r
	}, line)
	if len(line) > maxLineLength {
		line = strings.ToValidUTF8(line[:maxLineLength], "") + "…"
	}
	return line
}
