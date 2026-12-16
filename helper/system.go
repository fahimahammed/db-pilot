package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Cmd is a program with separate arguments. No shell ever reads them.
type Cmd struct {
	Name    string
	Args    []string
	Env     []string
	Stdin   io.Reader
	Timeout time.Duration
	// Run as this user instead of root. 0 means root.
	UID, GID uint32
}

// System is the server. Tests use a temporary folder and a list of recorded commands.
type System struct {
	Root       string
	Run        func(Cmd) (string, error)
	Addresses  func() ([]netip.Addr, error)
	Chown      func(path string, uid, gid int) error
	LookupUser func(name string) (uid, gid int, err error)
	Dial       func(address string) error
	Sleep      func(time.Duration)
	Now        func() time.Time
	Arch       string
}

func (s *System) path(p string) string { return filepath.Join(s.Root, p) }

const (
	stateDir    = "/var/lib/dbpilot"
	configDir   = "/etc/dbpilot"
	outputLimit = 256 * 1024
)

func realSystem() *System {
	return &System{
		Root: "/", Run: runCommand, Addresses: interfaceAddresses, Chown: os.Lchown,
		LookupUser: lookupUser, Sleep: time.Sleep, Now: time.Now, Arch: goArch,
		Dial: func(address string) error {
			c, err := net.DialTimeout("tcp", address, 2*time.Second)
			if err == nil {
				_ = c.Close()
			}
			return err
		},
	}
}

func runCommand(c Cmd) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), c.Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, c.Name, c.Args...)
	cmd.Env = append([]string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C.UTF-8", "HOME=/root"}, c.Env...)
	cmd.Dir = "/"
	cmd.Stdin = c.Stdin
	// Its own session, so that the end of the SSH connection does not stop it.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if c.UID != 0 {
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: c.UID, Gid: c.GID}
	}
	var out tail
	cmd.Stdout, cmd.Stderr = &out, &out
	// A service started by the program may keep the output open.
	cmd.WaitDelay = 5 * time.Second
	err := cmd.Run()
	if ctx.Err() != nil {
		err = fmt.Errorf("no answer within %s", c.Timeout)
	}
	if err != nil && !errors.Is(err, exec.ErrWaitDelay) {
		return out.String(), fmt.Errorf("%s failed: %w: %s", filepath.Base(c.Name), err, lastLines(out.String(), 8))
	}
	return out.String(), nil
}

// tail keeps only the end of a long output.
type tail struct{ buffer bytes.Buffer }

func (t *tail) Write(p []byte) (int, error) {
	n, _ := t.buffer.Write(p)
	if extra := t.buffer.Len() - outputLimit; extra > 0 {
		t.buffer.Next(extra)
	}
	return n, nil
}

func (t *tail) String() string { return t.buffer.String() }

func lastLines(text string, n int) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	joined := strings.Join(lines, "\n")
	if len(joined) > 2000 {
		joined = joined[len(joined)-2000:]
	}
	return joined
}

func (s *System) run(timeout time.Duration, name string, args ...string) (string, error) {
	return s.Run(Cmd{Name: name, Args: args, Timeout: timeout})
}

func interfaceAddresses() ([]netip.Addr, error) {
	list, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	var found []netip.Addr
	for _, a := range list {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			found = append(found, p.Addr())
		}
	}
	return found, nil
}

// writeFile replaces a file completely or not at all. It reports whether the content changed.
func (s *System) writeFile(path string, content []byte, mode fs.FileMode, uid, gid int) (bool, error) {
	target := s.path(path)
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return false, err
	}
	old, err := os.ReadFile(target)
	changed := err != nil || !bytes.Equal(old, content)
	temp := target + ".dbpilot-new"
	// A leftover of an earlier run, or something that somebody put here.
	if err := os.Remove(temp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	f, err := os.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return false, err
	}
	_, err = f.Write(content)
	if err == nil {
		err = s.Chown(temp, uid, gid)
	}
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(temp, target)
	}
	if err != nil {
		_ = os.Remove(temp)
		return false, err
	}
	if dir, err := os.Open(filepath.Dir(target)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return changed, nil
}

func (s *System) remove(path string) error {
	err := os.Remove(s.path(path))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func (s *System) exists(path string) bool {
	_, err := os.Lstat(s.path(path))
	return err == nil
}

var errBusy = errors.New("another operation is still running on this server")

func (s *System) lock() (func(), error) {
	if err := os.MkdirAll(s.path(stateDir), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(s.path(stateDir+"/lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, errBusy
	}
	return func() { _ = f.Close() }, nil
}

// receipt says which request was finished last. The hash tells the controller whether it was this one.
type receipt struct {
	OperationID string    `json:"operationId"`
	ArgsSHA256  string    `json:"argsSha256"`
	At          time.Time `json:"at"`
	// The name that PBM gave to a backup or a restore.
	Result string `json:"result,omitempty"`
}

func receiptPath(op string) string { return stateDir + "/receipts/" + op + ".json" }

func (s *System) readReceipt(op string) (*receipt, error) {
	data, err := os.ReadFile(s.path(receiptPath(op)))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var r receipt
	if err := json.Unmarshal(data, &r); err != nil {
		return nil, fmt.Errorf("the receipt of %s cannot be read", op)
	}
	return &r, nil
}

func (s *System) saveReceipt(op string, r receipt) error {
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	_, err = s.writeFile(receiptPath(op), data, 0o600, 0, 0)
	return err
}

func (s *System) finish(c *call) error { return s.finishWith(c, "") }

func (s *System) finishWith(c *call, result string) error {
	return s.saveReceipt(c.op, receipt{OperationID: c.operationID, ArgsSHA256: c.argsHash(), At: s.Now().UTC(), Result: result})
}

func (s *System) refuseChangedRepeat(c *call) error {
	old, err := s.readReceipt(c.op)
	if err != nil {
		return err
	}
	if old != nil && old.OperationID == c.operationID && old.ArgsSHA256 != c.argsHash() {
		return errors.New("this operation was already done with different content")
	}
	return nil
}
