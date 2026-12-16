package main

import (
	"errors"
	"os"
	"strings"
	"testing"
)

const backupPassword = "backup-password-123456"

// withMongo is a server where dbpilot has installed MongoDB and PBM.
func withMongo(t *testing.T) *server {
	s := newServer(t)
	s.install[mongoPackages[0].name] = "installed " + mongoPackages[0].version
	s.install[backupPackage] = "installed " + testedBackup["2.17.1"]
	s.active["mongod.service"] = "active"
	s.pbm = map[string]string{
		"status":  `{"cluster":[{"rs":"shop","nodes":[{"host":"10.0.0.5:27017","agent":"v2.17.1","role":"P","ok":true}]}]}`,
		"backup":  `{"name":"2026-12-16T02:00:00Z","storagePath":"s3://x"}`,
		"restore": `{"name":"2026-12-16T09:00:00.123456789Z","point-in-time":"2026-12-16T08:00:00"}`,
	}
	return s
}

func connection(change func(storage map[string]any)) map[string]any {
	storage := map[string]any{"endpoint": "https://abc.r2.cloudflarestorage.com", "region": "auto", "bucket": "shop-backups",
		"prefix": "shop-1a2b3c4d", "accessKeyId": "key-id", "secretAccessKey": "storage-secret/+="}
	if change != nil {
		change(storage)
	}
	return map[string]any{"password": backupPassword, "archive": true, "storage": storage}
}

func TestInstallBackup(t *testing.T) {
	s := withMongo(t)
	delete(s.install, backupPackage)
	s.must("backup.install", "a", map[string]string{"version": "2.17.1"})
	if !s.did("percona-backup-mongodb=2.17.1-1.noble") || !s.did("apt-mark hold percona-backup-mongodb") {
		t.Errorf("ran %v", s.ran)
	}
	if !strings.Contains(s.read("/etc/apt/sources.list.d/dbpilot-percona-backup.list"), "https://repo.percona.com/pbm/apt noble main") {
		t.Error("no package source")
	}
	if s.exists(policyPath) {
		t.Error("services stay blocked")
	}
	s.refuses("backup.install", map[string]string{"version": "9"}, "tested list")

	s = newServer(t)
	s.refuses("backup.install", map[string]string{"version": "2.17.1"}, "MongoDB is not installed")
}

func TestConnectBackupStorage(t *testing.T) {
	s := withMongo(t)
	s.must("backup.connect", "a", connection(nil))
	config := s.read(backupConfig)
	for _, want := range []string{`"enabled": true`, `"oplogSpanMin": 1`, `"endpointUrl": "https://abc.r2.cloudflarestorage.com"`, `"prefix": "shop-1a2b3c4d"`} {
		if !strings.Contains(config, want) {
			t.Errorf("no %s in %s", want, config)
		}
	}
	if !strings.Contains(s.read(agentEnvironment), backupPassword+"@127.0.0.1:27017") {
		t.Error("the agent has no address")
	}
	for path, mode := range map[string]os.FileMode{agentEnvironment: 0o600, backupConfig: 0o640} {
		if info, err := os.Stat(s.path(path)); err != nil || info.Mode().Perm() != mode {
			t.Errorf("%s: %v %v", path, info, err)
		}
	}
	dropIn := s.read("/etc/systemd/system/pbm-agent.service.d/dbpilot.conf")
	if !strings.Contains(dropIn, "Restart=on-failure") || strings.Contains(dropIn, "Requires=") || strings.Contains(dropIn, "BindsTo=") {
		t.Errorf("a restore stops MongoDB, and that must not stop the agent: %s", dropIn)
	}
	if s.active[agentUnit] != "active" || !s.did("pbm config --file="+backupConfig+" --wait") {
		t.Errorf("ran %v", s.ran)
	}
	for _, line := range s.ran {
		if strings.Contains(line, backupPassword) || strings.Contains(line, "storage-secret") {
			t.Errorf("a secret is in the arguments: %s", line)
		}
	}
}

func TestConnectBackupExplainsWhatTheAgentSays(t *testing.T) {
	s := withMongo(t)
	s.pbm["status"] = `{"cluster":[{"rs":"shop","nodes":[{"host":"x","ok":false,"errors":["storage: ` + backupPassword + ` AccessDenied"]}]}]}`
	r := s.ask("backup.connect", "a", connection(nil))
	if r.OK || !strings.Contains(r.Error, "AccessDenied") || strings.Contains(r.Error, backupPassword) {
		t.Errorf("got %+v", r)
	}
}

func TestConnectBackupWaitsOnlyForItsOwnAgent(t *testing.T) {
	args := func(member string) map[string]any {
		a := connection(nil)
		a["member"] = member
		return a
	}
	s := withMongo(t)
	s.pbm["status"] = `{"cluster":[{"rs":"shop","nodes":[{"host":"10.0.0.5:27017","ok":true},{"host":"10.0.0.6:27017","ok":false,"errors":["no agent"]}]}]}`
	s.must("backup.connect", "a", args("10.0.0.5:27017"))
	if r := s.ask("backup.connect", "b", args("10.0.0.6:27017")); r.OK || !strings.Contains(r.Error, "no agent") {
		t.Errorf("got %+v", r)
	}
	if r := s.ask("backup.connect", "c", args("10.0.0.9:27017")); r.OK {
		t.Error("an agent that PBM does not know counts as ready")
	}
	s.refuses("backup.connect", args("a b"), "member")
}

func TestConnectBackupRefusesBadInput(t *testing.T) {
	for name, change := range map[string]func(map[string]any){
		"http":         func(m map[string]any) { m["endpoint"] = "http://abc.test" },
		"path":         func(m map[string]any) { m["endpoint"] = "https://abc.test/x" },
		"bucket":       func(m map[string]any) { m["bucket"] = "../x" },
		"prefix":       func(m map[string]any) { m["prefix"] = "a/b" },
		"line in key":  func(m map[string]any) { m["secretAccessKey"] = "a\nb" },
		"unknown":      func(m map[string]any) { m["file"] = "/etc/shadow" },
		"empty prefix": func(m map[string]any) { m["prefix"] = "" },
	} {
		t.Run(name, func(t *testing.T) {
			s := withMongo(t)
			if r := s.ask("backup.connect", "a", connection(change)); r.OK {
				t.Error("accepted")
			}
			if s.exists(backupConfig) || s.exists(agentEnvironment) {
				t.Error("it wrote a file")
			}
		})
	}
}

func TestRunBackupKeepsItsName(t *testing.T) {
	s := withMongo(t)
	s.refuses("backup.run", none{}, "no backup storage")
	s.must("backup.connect", "a", connection(nil))
	s.must("backup.run", "b", none{})
	if !s.did("pbm backup --type=physical --wait") {
		t.Errorf("ran %v", s.ran)
	}
	if r, _ := s.readReceipt("backup.run"); r == nil || r.Result != "2026-12-16T02:00:00Z" {
		t.Errorf("receipt %+v", r)
	}
	s.pbm["backup"] = `nothing useful`
	s.refuses("backup.run", none{}, "did not say")
}

func restoreRequest() map[string]string {
	return map[string]string{"from": "shop", "to": "shop-copy", "time": "2026-12-16T08:00:00", "backup": ""}
}

// restoring answers as PBM does during a physical restore: it stops MongoDB and leaves it off.
func restoring(s *server, states ...string) {
	s.must("backup.connect", "a", connection(nil))
	s.ran = nil
	s.onPbm = func(line string) {
		if strings.HasPrefix(line, "pbm restore") {
			s.pbm["describe-restore"] = ""
		}
		if strings.HasPrefix(line, "pbm describe-restore") && len(states) > 0 {
			s.pbm["describe-restore"] = states[0]
			states = states[1:]
			if strings.Contains(s.pbm["describe-restore"], `"done"`) {
				delete(s.active, "mongod.service")
				delete(s.active, agentUnit)
			}
		}
	}
}

func TestRestore(t *testing.T) {
	s := withMongo(t)
	restoring(s, "not found", `{"status":"running"}`, `{"status":"done"}`)
	s.must("backup.restore", "r", restoreRequest())
	for _, want := range []string{
		"pbm restore --time=2026-12-16T08:00:00 --replset-remapping=shop-copy=shop --yes --out=json",
		"pbm describe-restore 2026-12-16T09:00:00.123456789Z --config=" + backupConfig + " --out=json",
		"systemctl restart mongod.service", "systemctl disable --now " + agentUnit,
	} {
		if !s.did(want) {
			t.Errorf("did not run %q: %v", want, s.ran)
		}
	}
	if s.exists(backupConfig) || s.exists(agentEnvironment) || s.exists(restoreState) {
		t.Error("the new server still has the key of the old storage")
	}
	if r, _ := s.readReceipt("backup.restore"); r == nil || r.Result != "2026-12-16T09:00:00.123456789Z" {
		t.Errorf("receipt %+v", r)
	}
}

func TestRestoreOfOneBackup(t *testing.T) {
	s := withMongo(t)
	restoring(s, `{"status":"done"}`)
	args := restoreRequest()
	args["time"], args["backup"], args["to"] = "", "2026-12-16T02:00:00Z", "shop"
	s.must("backup.restore", "r", args)
	if !s.did("pbm restore 2026-12-16T02:00:00Z --yes --out=json") {
		t.Errorf("ran %v", s.ran)
	}
}

func TestRestoreThatFailsLeavesMongoOff(t *testing.T) {
	for _, state := range []string{`{"status":"error","error":"no space left"}`, `{"status":"partlyDone","replsets":[{"nodes":[{"error":"no space left"}]}]}`} {
		s := withMongo(t)
		restoring(s, state)
		s.refuses("backup.restore", restoreRequest(), "no space left")
		if s.did("systemctl restart mongod") {
			t.Error("it started MongoDB with incomplete data")
		}
	}
}

func TestRestoreIsFollowedAfterAnInterruption(t *testing.T) {
	s := withMongo(t)
	restoring(s, `{"status":"running"}`)
	s.Sleep = nil // The helper is killed while it waits.
	func() {
		defer func() { _ = recover() }()
		s.ask("backup.restore", "r", restoreRequest())
	}()
	s.Sleep = noSleep
	s.pbm["describe-restore"] = `{"status":"done"}`
	delete(s.active, "mongod.service")
	s.ran = nil
	s.must("backup.restore", "r", restoreRequest())
	if s.did("pbm restore ") {
		t.Error("it started a second restore")
	}
}

func TestRestoreRefuses(t *testing.T) {
	s := withMongo(t)
	restoring(s)
	for _, unit := range []string{"mongod.service", agentUnit} {
		s.restart = map[string]string{unit: "always"}
		s.refuses("backup.restore", restoreRequest(), "Restart=always")
	}
	s.restart = nil
	for name, change := range map[string]func(map[string]string){
		"both":     func(m map[string]string) { m["backup"] = "2026-12-16T02:00:00Z" },
		"neither":  func(m map[string]string) { m["time"] = "" },
		"option":   func(m map[string]string) { m["time"], m["backup"] = "", "--help" },
		"time":     func(m map[string]string) { m["time"] = "now" },
		"set name": func(m map[string]string) { m["from"] = "a=b,c" },
	} {
		args := restoreRequest()
		change(args)
		if r := s.ask("backup.restore", "x", args); r.OK {
			t.Errorf("%s: accepted", name)
		}
	}
	if s.did("pbm restore") {
		t.Error("it started a restore")
	}
}

func TestRetireStopsBackups(t *testing.T) {
	s := withMongo(t)
	s.must("backup.connect", "a", connection(nil))
	s.must("mongodb.retire", "b", none{})
	if s.active[agentUnit] == "active" || s.exists(backupConfig) || s.exists(agentEnvironment) {
		t.Error("the server can still use the storage")
	}
}

func TestStatusShowsTheAgent(t *testing.T) {
	s := withMongo(t)
	s.active[agentUnit] = "active"
	result := s.ask("status", "a", none{}).Result.(map[string]any)
	if result["backup"].(map[string]any)["active"] != "active" || result["packages"].(map[string]any)[backupPackage] != testedBackup["2.17.1"] {
		t.Errorf("status %v", result)
	}
}

var errPbm = errors.New("exit status 1")
