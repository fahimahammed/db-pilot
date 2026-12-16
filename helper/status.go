package main

import (
	"os"
	"strings"
	"time"
)

const quick = 20 * time.Second

type status struct {
	// Another operation is running now, so the rest may change at any moment.
	Busy     bool                `json:"busy"`
	Kernel   string              `json:"kernel"`
	Packages map[string]string   `json:"packages"`
	Mongod   unitState           `json:"mongod"`
	Backup   unitState           `json:"backup"`
	Firewall firewallState       `json:"firewall"`
	Receipts map[string]*receipt `json:"receipts"`
}

type unitState struct {
	Active  string `json:"active"`
	Enabled string `json:"enabled"`
}

type firewallState struct {
	Loaded          bool `json:"loaded"`
	RollbackPending bool `json:"rollbackPending"`
}

// readStatus changes nothing. Programs that answer with an exit code other than 0 are normal here.
func readStatus(s *System) (any, error) {
	result := status{Packages: map[string]string{}, Receipts: map[string]*receipt{}}
	if unlock, err := s.lock(); err == nil {
		defer unlock()
	} else if err == errBusy {
		result.Busy = true
	} else {
		return nil, err
	}
	kernel, err := s.run(quick, "uname", "-r")
	if err != nil {
		return nil, err
	}
	result.Kernel = strings.TrimSpace(kernel)
	for _, p := range mongoPackages {
		result.Packages[p.name] = s.packageState(p.name)
	}
	result.Packages[backupPackage] = s.packageState(backupPackage)
	result.Backup = unitState{Active: s.unit("is-active", agentUnit), Enabled: s.unit("is-enabled", agentUnit)}
	result.Mongod = unitState{Active: s.unit("is-active", "mongod.service"), Enabled: s.unit("is-enabled", "mongod.service")}
	_, err = s.run(quick, "nft", "list", "table", "inet", "dbpilot")
	result.Firewall.Loaded = err == nil
	result.Firewall.RollbackPending = s.unit("is-active", rollbackUnit+".timer") == "active"
	for op := range operations {
		r, err := s.readReceipt(op)
		if err != nil {
			return nil, err
		}
		if r != nil {
			result.Receipts[op] = r
		}
	}
	return result, nil
}

// packageState returns the version, "" when it is absent, or "broken" when it is half installed.
func (s *System) packageState(name string) string {
	out, err := s.run(quick, "dpkg-query", "-W", "-f", "${db:Status-Status} ${Version}", name)
	if err != nil {
		return ""
	}
	state, version, _ := strings.Cut(strings.TrimSpace(out), " ")
	switch state {
	case "installed":
		return version
	case "not-installed", "config-files", "":
		return ""
	}
	return "broken"
}

func (s *System) unit(question, unit string) string {
	out, _ := s.run(quick, "systemctl", question, unit)
	return strings.TrimSpace(out)
}

func readDirNames(path string) ([]string, error) {
	entries, err := os.ReadDir(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names, err
}
