package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// server is a fake Ubuntu server: a temporary root folder and recorded commands.
type server struct {
	*System
	t       *testing.T
	ran     []string
	input   []byte
	kernel  string
	active  map[string]string
	install map[string]string
	fail    string
	// What each pbm command prints, and what else it does.
	pbm     map[string]string
	onPbm   func(line string)
	restart map[string]string
}

func noSleep(time.Duration) {}

func newServer(t *testing.T) *server {
	s := &server{t: t, kernel: "6.8.0-50-generic", active: map[string]string{}, install: map[string]string{}}
	s.System = &System{
		Root: t.TempDir(), Run: s.run,
		Addresses:  func() ([]netip.Addr, error) { return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil },
		Chown:      func(string, int, int) error { return nil },
		LookupUser: func(string) (int, int, error) { return 112, 113, nil },
		Dial: func(string) error {
			if s.active["mongod.service"] == "active" {
				return nil
			}
			return errors.New("refused")
		},
		Sleep: noSleep, Now: time.Now, Arch: "amd64",
	}
	return s
}

func (s *server) run(c Cmd) (string, error) {
	line := c.Name + " " + strings.Join(c.Args, " ")
	s.ran = append(s.ran, line)
	if s.fail != "" && strings.Contains(line, s.fail) {
		return "", errors.New("broken: " + line)
	}
	if c.Stdin != nil {
		s.input, _ = io.ReadAll(c.Stdin)
	}
	last := ""
	if len(c.Args) > 0 {
		last = c.Args[len(c.Args)-1]
	}
	switch {
	case c.Name == "uname":
		return s.kernel + "\n", nil
	case c.Name == "pbm":
		if s.onPbm != nil {
			s.onPbm(line)
		}
		out := s.pbm[c.Args[0]]
		if out == "" && c.Args[0] != "config" {
			return out, errPbm
		}
		return out + "\n", nil
	case strings.HasPrefix(line, "systemctl show"):
		if state, ok := s.restart[last]; ok {
			return state + "\n", nil
		}
		return "on-failure\n", nil
	case c.Name == "dpkg-query":
		if state, ok := s.install[last]; ok {
			return state, nil
		}
		return "", errors.New("no packages found")
	case strings.HasPrefix(line, "systemctl is-active"):
		if state, ok := s.active[last]; ok {
			return state + "\n", nil
		}
		return "inactive\n", errors.New("exit 3")
	case strings.HasPrefix(line, "systemctl stop"), strings.HasPrefix(line, "systemctl disable"):
		for _, unit := range c.Args[1:] {
			delete(s.active, unit)
		}
	case strings.HasPrefix(line, "systemctl restart"), strings.HasPrefix(line, "systemctl enable --now"):
		s.active[last] = "active"
	case c.Name == "systemd-run":
		s.active[rollbackUnit+".timer"] = "active"
	case c.Name == "apt-get" && strings.Contains(line, " purge "):
		for _, a := range c.Args {
			delete(s.install, a)
		}
	case c.Name == "apt-get" && strings.Contains(line, "percona"):
		if !s.exists(policyPath) {
			s.t.Error("services could start during the installation")
		}
		for _, a := range c.Args {
			if name, version, ok := strings.Cut(a, "="); ok && strings.HasPrefix(name, "percona") {
				s.install[name] = "installed " + version
			}
		}
	}
	return "", nil
}

func (s *server) ask(op, id string, args any) response {
	s.t.Helper()
	a, _ := json.Marshal(args)
	line, _ := json.Marshal(request{Protocol: 1, OperationID: id, Op: op, Args: a})
	return s.send(append(line, '\n'))
}

func (s *server) send(input []byte) response {
	s.t.Helper()
	var out bytes.Buffer
	serve(s.System, bytes.NewReader(input), &out)
	var r response
	if err := json.Unmarshal(out.Bytes(), &r); err != nil {
		s.t.Fatalf("not one JSON answer: %q", out.String())
	}
	return r
}

func (s *server) must(op, id string, args any) {
	s.t.Helper()
	if r := s.ask(op, id, args); !r.OK {
		s.t.Fatalf("%s: %s", op, r.Error)
	}
}

func (s *server) refuses(op string, args any, reason string) {
	s.t.Helper()
	r := s.ask(op, "x1", args)
	if r.OK || !strings.Contains(r.Error, reason) {
		s.t.Errorf("%s: got %+v, want an error with %q", op, r, reason)
	}
}

func (s *server) read(path string) string {
	data, _ := os.ReadFile(s.path(path))
	return string(data)
}

func (s *server) did(part string) bool {
	return strings.Contains(strings.Join(s.ran, "\n"), part)
}

type none struct{}

func TestRequestsThatAreRefused(t *testing.T) {
	for name, input := range map[string]string{
		"empty":             ``,
		"not JSON":          `hello`,
		"unknown field":     `{"protocol":1,"operationId":"a","op":"status","args":{},"path":"/etc"}`,
		"wrong protocol":    `{"protocol":2,"operationId":"a","op":"status","args":{}}`,
		"unknown operation": `{"protocol":1,"operationId":"a","op":"exec","args":{}}`,
		"path as id":        `{"protocol":1,"operationId":"../a","op":"system.prepare","args":{}}`,
		"two documents":     `{"protocol":1,"operationId":"a","op":"status","args":{}}{}`,
		"unknown argument":  `{"protocol":1,"operationId":"a","op":"mongodb.install","args":{"version":"8.0.40-17","url":"x"}}`,
		"too large":         `{"protocol":1,"operationId":"` + strings.Repeat("a", requestLimit) + `"}`,
	} {
		t.Run(name, func(t *testing.T) {
			s := newServer(t)
			if r := s.send([]byte(input)); r.OK || r.Error == "" {
				t.Errorf("accepted: %+v", r)
			}
			if len(s.ran) > 0 {
				t.Errorf("it ran %v", s.ran)
			}
		})
	}
}

func FuzzRequest(f *testing.F) {
	f.Add([]byte(`{"protocol":1,"operationId":"a","op":"firewall.apply","args":{"ssh":{"port":22,"from":["10.0.0.1/32"]},"clients":[]}}`))
	f.Add([]byte(`{"protocol":1,"operationId":"a","op":"mongodb.configure","args":{"address":"10.0.0.5","replicaSet":"a"}}`))
	f.Add([]byte(`{"protocol":1,"operationId":"a","op":"server.reset","args":{}}`))
	f.Add([]byte(`{"protocol":1,"operationId":"a","op":"backup.restore","args":{"from":"a","to":"b","time":"2026-12-16T08:00:00","backup":""}}`))
	f.Fuzz(func(t *testing.T, input []byte) {
		s := newServer(t)
		s.send(input)
		allowed := map[string]bool{"uname": true, "dpkg-query": true, "dpkg": true, "apt-get": true, "apt-mark": true,
			"systemctl": true, "nft": true, "systemd-run": true, "sysctl": true, "mongorestore": true, "pbm": true}
		for _, line := range s.ran {
			if name, _, _ := strings.Cut(line, " "); !allowed[name] {
				t.Errorf("ran %q", line)
			}
		}
	})
}

func TestErrorsDoNotRepeatTheInput(t *testing.T) {
	s := newServer(t)
	r := s.send([]byte(`{"protocol":1,"operationId":"a","op":"mongodb.configure","args":{"certificate":["SECRET"],"SECRET":1}}`))
	if r.OK || strings.Contains(r.Error, "SECRET") {
		t.Errorf("got %+v", r)
	}
}

func TestOnlyOneOperationAtATime(t *testing.T) {
	s := newServer(t)
	unlock, err := s.lock()
	if err != nil {
		t.Fatal(err)
	}
	s.refuses("system.prepare", none{}, "still running")
	r := s.ask("status", "a", none{})
	if !r.OK || r.Result.(map[string]any)["busy"] != true {
		t.Errorf("status: %+v", r)
	}
	unlock()
	s.must("system.prepare", "a", none{})
}

func TestPrepare(t *testing.T) {
	s := newServer(t)
	s.must("system.prepare", "a", none{})
	if !strings.Contains(s.read("/etc/apt/preferences.d/dbpilot-kernel"), "Pin-Priority: -1") {
		t.Error("the kernel is not kept")
	}
	if !s.did("install -y --no-install-recommends nftables") {
		t.Error("nftables is not installed")
	}

	s = newServer(t)
	s.kernel = "7.0.0-1021-aws"
	s.refuses("system.prepare", none{}, "kernel 7.0.0-1021-aws")

	s = newServer(t)
	_, _ = s.writeFile("/etc/ufw/ufw.conf", []byte("ENABLED=yes\n"), 0o644, 0, 0)
	s.refuses("system.prepare", none{}, "ufw")
	if s.did("apt-get") {
		t.Error("it changed a server that it refused")
	}
}

func TestInstall(t *testing.T) {
	version := map[string]string{"version": "8.0.40-17"}
	s := newServer(t)
	s.must("mongodb.install", "a", version)
	if !s.did("percona-server-mongodb-server=8.0.40-17.noble") || !s.did("apt-mark hold percona-server-mongodb-server") {
		t.Errorf("ran %v", s.ran)
	}
	if target, _ := os.Readlink(s.path("/etc/systemd/system/percona-telemetry-agent.service")); target != "/dev/null" {
		t.Error("the telemetry agent can start")
	}
	if s.exists(policyPath) {
		t.Error("services stay blocked after the installation")
	}
	s.must("mongodb.install", "b", version)

	s = newServer(t)
	s.fail = "percona-server-mongodb-server="
	s.refuses("mongodb.install", version, "broken")
	if s.exists(policyPath) {
		t.Error("services stay blocked after a failed installation")
	}
	if r, _ := s.readReceipt("mongodb.install"); r != nil {
		t.Error("a failed installation left a receipt")
	}

	s = newServer(t)
	_, _ = s.writeFile(dataDir+"/WiredTiger", nil, 0o600, 0, 0)
	s.refuses("mongodb.install", version, "not empty")
	s.refuses("mongodb.install", map[string]string{"version": "9.0.0"}, "tested list")

	s = newServer(t)
	_, _ = s.writeFile(policyPath, []byte("other"), 0o755, 0, 0)
	s.refuses("mongodb.install", version, "not written by dbpilot")
	if s.read(policyPath) != "other" {
		t.Error("it removed a file of somebody else")
	}
}

func rules(from, clients []string) map[string]any {
	return map[string]any{"ssh": map[string]any{"port": 22, "from": from}, "clients": clients}
}

func TestFirewallIsConfirmedOrUndone(t *testing.T) {
	s := newServer(t)
	s.must("firewall.apply", "a", rules([]string{"10.0.0.1/32"}, []string{"10.0.0.9/32"}))
	timer, load := -1, -1
	for i, line := range s.ran {
		if strings.HasPrefix(line, "systemd-run") {
			timer = i
		}
		if line == "nft -f "+nextPath {
			load = i
		}
	}
	if timer == -1 || load < timer {
		t.Fatalf("the rules were loaded before the timer started: %v", s.ran)
	}
	if s.exists(rulesPath) {
		t.Fatal("rules were saved for the next boot before they were confirmed")
	}
	if s.read(previousPath) != replaceTable {
		t.Errorf("undoing the first rules loads %q", s.read(previousPath))
	}
	if r := s.ask("firewall.confirm", "other", none{}); r.OK {
		t.Error("another operation could confirm")
	}
	s.must("firewall.confirm", "a", none{})
	first := s.read(rulesPath)
	if !strings.Contains(first, "ip saddr 10.0.0.9/32 tcp dport 27017 accept") || s.active[bootUnit] != "active" {
		t.Errorf("rules: %s", first)
	}
	if r, _ := s.readReceipt("firewall.apply"); r == nil || r.OperationID != "a" {
		t.Error("no receipt")
	}

	s.must("firewall.apply", "b", rules([]string{"10.0.0.2/32"}, nil))
	if s.read(previousPath) != first {
		t.Error("undoing does not bring back the last confirmed rules")
	}
	delete(s.active, rollbackUnit+".timer")
	if r := s.ask("firewall.confirm", "b", none{}); r.OK || !strings.Contains(r.Error, "undone") {
		t.Errorf("a late confirmation was accepted: %+v", r)
	}
	if s.read(rulesPath) != first {
		t.Error("rules that were undone were saved")
	}
}

func TestFirewallRules(t *testing.T) {
	var a firewallArgs
	a.SSH.Port, a.SSH.From, a.Clients = 2222, []string{"2001:db8::1/128", "10.0.0.1/32"}, []string{"0.0.0.0/0"}
	text, err := firewallRules(a)
	if err != nil {
		t.Fatal(err)
	}
	drop, open := strings.Index(text, "tcp dport 27017 drop"), strings.Index(text, "ct state established")
	if drop == -1 || drop > open {
		t.Error("a removed client keeps its open connection")
	}
	for _, want := range []string{"policy drop", "ip6 saddr 2001:db8::1/128 tcp dport 2222 accept", "meta nfproto ipv4 tcp dport 27017 accept"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in\n%s", want, text)
		}
	}
	s := newServer(t)
	for reason, args := range map[string]any{
		"nobody":         rules(nil, nil),
		"valid network":  rules([]string{"10.0.0.1/32"}, []string{"10.0.0.5/24"}),
		"need an IPv4":   rules([]string{"10.0.0.1/32"}, []string{"2001:db8::/64"}),
		"not a valid ne": rules([]string{"10.0.0.1/32 accept; flush ruleset"}, nil),
	} {
		s.refuses("firewall.apply", args, reason)
	}
	if s.did("nft") {
		t.Error("refused rules were loaded")
	}
}

// issue makes a CA and a certificate for the given names.
func issue(t *testing.T, ips []string, dns []string) (string, string) {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "ca"}, IsCA: true,
		BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "n"}, DNSNames: dns,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		NotBefore:   time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	for _, ip := range ips {
		leaf.IPAddresses = append(leaf.IPAddresses, net.ParseIP(ip))
	}
	caDER, _ := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	der, err := x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, _ := x509.MarshalPKCS8PrivateKey(key)
	block := func(kind string, b []byte) string {
		return string(pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: b}))
	}
	return block("CERTIFICATE", caDER), block("CERTIFICATE", der) + block("PRIVATE KEY", keyDER)
}

func TestConfigure(t *testing.T) {
	ca, certificate := issue(t, []string{"127.0.0.1", "10.0.0.5"}, []string{"n1.shop.db.example.com"})
	args := func(change func(*configureArgs)) configureArgs {
		a := configureArgs{ClusterID: "c1", ReplicaSet: "shop", Address: "10.0.0.5", CA: ca, Certificate: certificate, Connections: 1000}
		if change != nil {
			change(&a)
		}
		return a
	}
	s := newServer(t)
	s.refuses("mongodb.configure", args(nil), "firewall is not active")
	if s.did("restart mongod") {
		t.Fatal("MongoDB started without a firewall")
	}
	s.must("firewall.apply", "a", rules([]string{"10.0.0.1/32"}, nil))
	s.must("firewall.confirm", "a", none{})

	s.must("mongodb.configure", "a", args(nil))
	config := s.read(mongodConf)
	for _, want := range []string{`"authorization": "enabled"`, `"mode": "requireTLS"`, `"bindIp": "127.0.0.1,10.0.0.5"`, `"replSetName": "shop"`} {
		if !strings.Contains(config, want) {
			t.Errorf("missing %s", want)
		}
	}
	if info, _ := os.Stat(s.path(certPath)); info.Mode().Perm() != 0o640 {
		t.Errorf("the private key has mode %v", info.Mode())
	}
	for _, line := range s.ran {
		if strings.Contains(line, "PRIVATE") {
			t.Error("the private key is in a command")
		}
	}
	restarts := func() int { return strings.Count(strings.Join(s.ran, "\n"), "restart mongod") }
	if restarts() != 1 {
		t.Fatalf("%d restarts", restarts())
	}

	s.must("mongodb.configure", "b", args(func(a *configureArgs) { a.Hostname = "n1.shop.db.example.com" }))
	if restarts() != 1 {
		t.Error("a new name needs no restart")
	}
	if !strings.Contains(s.read("/etc/hosts"), "10.0.0.5 n1.shop.db.example.com # dbpilot") {
		t.Errorf("hosts: %q", s.read("/etc/hosts"))
	}
	s.must("mongodb.configure", "c", args(func(a *configureArgs) { a.Connections = 2000 }))
	if restarts() != 2 || strings.Contains(s.read("/etc/hosts"), "# dbpilot") {
		t.Error("the new limit is not used, or the old name stayed")
	}

	if r := s.ask("mongodb.configure", "c", args(nil)); r.OK || !strings.Contains(r.Error, "different content") {
		t.Errorf("the same id with other content: %+v", r)
	}

	for reason, change := range map[string]func(*configureArgs){
		"no network interface":    func(a *configureArgs) { a.Address = "10.0.0.6" },
		"IPv4 address":            func(a *configureArgs) { a.Address = "0.0.0.0" },
		"replica set name":        func(a *configureArgs) { a.ReplicaSet = "a b" },
		"host name":               func(a *configureArgs) { a.Hostname = "x\n1.1.1.1 evil.com" },
		"connection limit":        func(a *configureArgs) { a.Connections = 1 },
		"not valid for n2":        func(a *configureArgs) { a.Hostname = "n2.shop.db.example.com" },
		"do not belong together":  func(a *configureArgs) { a.Certificate = "x" },
		"not one PEM certificate": func(a *configureArgs) { a.CA = ca + ca },
		"other member":            func(a *configureArgs) { a.Hosts = []memberHost{{"10.0.0.6", "x\n1.1.1.1 evil.com"}} },
		"address of another":      func(a *configureArgs) { a.Hosts = []memberHost{{"127.0.0.1", "n2.shop.db.example.com"}} },
	} {
		s.refuses("mongodb.configure", args(change), reason)
	}
}

func TestMembersFindEachOtherByName(t *testing.T) {
	ca, certificate := issue(t, []string{"127.0.0.1", "10.0.0.5"}, []string{"n1.shop.db.example.com"})
	a := configureArgs{ClusterID: "c1", ReplicaSet: "shop", Address: "10.0.0.5", Hostname: "n1.shop.db.example.com",
		CA: ca, Certificate: certificate, Connections: 1000}
	s := newServer(t)
	s.must("firewall.apply", "a", rules([]string{"10.0.0.1/32"}, nil))
	s.must("firewall.confirm", "a", none{})
	s.must("mongodb.configure", "a", a)
	a.Hosts = []memberHost{{"10.0.0.6", "n2.shop.db.example.com"}, {"10.0.0.7", "n3.shop.db.example.com"}}
	s.must("mongodb.configure", "b", a)
	want := "10.0.0.5 n1.shop.db.example.com # dbpilot\n10.0.0.6 n2.shop.db.example.com # dbpilot\n10.0.0.7 n3.shop.db.example.com # dbpilot\n"
	// The second file is what the server restores at every start of MongoDB.
	if !strings.HasSuffix(s.read("/etc/hosts"), want) || s.read(hostsPath) != want {
		t.Errorf("hosts: %q, saved %q", s.read("/etc/hosts"), s.read(hostsPath))
	}
	if n := strings.Count(strings.Join(s.ran, "\n"), "restart mongod"); n != 1 {
		t.Errorf("%d restarts, but names need none", n)
	}
	a.Hosts = a.Hosts[1:]
	s.must("mongodb.configure", "c", a)
	if strings.Contains(s.read("/etc/hosts"), "n2.shop") {
		t.Error("a removed member is still known")
	}
}

func TestConfigureExplainsWhyMongoDidNotStart(t *testing.T) {
	ca, certificate := issue(t, []string{"127.0.0.1", "10.0.0.5"}, nil)
	a := configureArgs{ClusterID: "c", ReplicaSet: "shop", Address: "10.0.0.5", CA: ca, Certificate: certificate, Connections: 100}
	s := newServer(t)
	s.must("firewall.apply", "a", rules([]string{"10.0.0.1/32"}, nil))
	s.must("firewall.confirm", "a", none{})
	_, _ = s.writeFile("/var/log/mongodb/mongod.log", []byte(`{"s":"I","msg":"fine"}`+"\n"+`{"s":"E","msg":"Disk is full"}`+"\n"), 0o600, 0, 0)
	dial := s.Dial
	s.Dial = func(string) error { return errors.New("refused") }
	s.refuses("mongodb.configure", a, "Disk is full")
	if r, _ := s.readReceipt("mongodb.configure"); r != nil {
		t.Error("it left a receipt")
	}
	// The files are already there, so only the missing receipt says that a restart is needed.
	s.Dial = dial
	s.must("mongodb.configure", "b", a)
}

func TestImport(t *testing.T) {
	uri := "mongodb://import-x:" + strings.Repeat("p", 24) + "@127.0.0.1:27017/?tls=true&tlsCAFile=/etc/dbpilot/tls/ca.pem&authSource=admin&directConnection=true"
	good := importArgs{URI: uri, From: "old", To: "shop", Bytes: 7, Gzip: true}
	send := func(s *server, a importArgs, body string) response {
		args, _ := json.Marshal(a)
		line, _ := json.Marshal(request{Protocol: 1, OperationID: "a", Op: "mongodb.import", Args: args})
		return s.send([]byte(string(line) + "\n" + body))
	}
	s := newServer(t)
	if r := send(s, good, "archive"); !r.OK || string(s.input) != "archive" {
		t.Fatalf("%+v, input %q", r, s.input)
	}
	if s.did(strings.Repeat("p", 24)) {
		t.Error("the password is in a command")
	}
	if files, _ := filepath.Glob(s.path("/run/dbpilot/*")); len(files) > 0 {
		t.Errorf("left behind: %v", files)
	}
	if r := send(newServer(t), good, "arch"); r.OK || !strings.Contains(r.Error, "only 4 of 7") {
		t.Errorf("a short archive: %+v", r)
	}
	for name, change := range map[string]func(*importArgs){
		"admin":        func(a *importArgs) { a.To = "admin" },
		"option":       func(a *importArgs) { a.From = "x --drop" },
		"other server": func(a *importArgs) { a.URI = strings.Replace(uri, "127.0.0.1", "10.0.0.9", 1) },
	} {
		a, s := good, newServer(t)
		change(&a)
		if r := send(s, a, "archive"); r.OK || s.did("mongorestore") {
			t.Errorf("%s: %+v", name, r)
		}
	}
}

func TestRetireKeepsTheData(t *testing.T) {
	s := newServer(t)
	s.install["percona-server-mongodb-server"] = "installed 8.0.40-17.noble"
	s.active["mongod.service"] = "active"
	_, _ = s.writeFile(dataDir+"/WiredTiger", []byte("x"), 0o600, 0, 0)
	s.must("mongodb.retire", "a", none{})
	if s.active["mongod.service"] != "" || s.read(dataDir+"/WiredTiger") != "x" {
		t.Error("MongoDB runs, or its data is gone")
	}
}

func TestStatus(t *testing.T) {
	s := newServer(t)
	s.install["percona-server-mongodb-server"] = "half-configured 8.0.40-17.noble"
	s.must("system.prepare", "op1", none{})
	result := s.ask("status", "x", none{}).Result.(map[string]any)
	if result["packages"].(map[string]any)["percona-server-mongodb-server"] != "broken" {
		t.Errorf("packages: %v", result["packages"])
	}
	if result["receipts"].(map[string]any)["system.prepare"].(map[string]any)["operationId"] != "op1" {
		t.Errorf("receipts: %v", result["receipts"])
	}
}

func TestWriteFileReplacesALinkInsteadOfFollowingIt(t *testing.T) {
	s := newServer(t)
	outside := filepath.Join(t.TempDir(), "outside")
	_ = os.WriteFile(outside, []byte("safe"), 0o644)
	_ = os.MkdirAll(s.path("/etc"), 0o755)
	_ = os.Symlink(outside, s.path("/etc/x.dbpilot-new"))
	_ = os.Symlink(outside, s.path("/etc/x"))
	if _, err := s.writeFile("/etc/x", []byte("new"), 0o644, 0, 0); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(outside); string(data) != "safe" || s.read("/etc/x") != "new" {
		t.Error("it followed the link")
	}
}

func TestRunCommandKeepsTheEndOfTheOutput(t *testing.T) {
	_, err := runCommand(Cmd{Name: "sh", Args: []string{"-c", "echo first; echo last; exit 3"}, Timeout: time.Second * 5})
	if err == nil || !strings.Contains(err.Error(), "last") {
		t.Errorf("got %v", err)
	}
	if _, err := runCommand(Cmd{Name: "sleep", Args: []string{"9"}, Timeout: 50 * time.Millisecond}); err == nil || !strings.Contains(err.Error(), "no answer") {
		t.Errorf("got %v", err)
	}
	var big tail
	_, _ = io.Copy(&big, strings.NewReader(strings.Repeat("x", outputLimit*3)))
	if len(big.String()) > outputLimit {
		t.Error("the output has no limit")
	}
}

func stoppedServer(t *testing.T) *server {
	s := newServer(t)
	s.install["percona-server-mongodb-server"] = "installed 8.0.40-17.noble"
	_, _ = s.writeFile(dataDir+"/WiredTiger", []byte("x"), 0o600, 0, 0)
	_, _ = s.writeFile(dataDir+"/diagnostic.data/metrics", []byte("y"), 0o600, 0, 0)
	_, _ = s.writeFile(caPath, []byte("ca"), 0o644, 0, 0)
	_, _ = s.writeFile(certPath, []byte("key"), 0o640, 0, 0)
	s.must("system.prepare", "p", none{})
	s.must("mongodb.retire", "r", none{})
	return s
}

func TestResetRemovesTheDataOfAStoppedServer(t *testing.T) {
	s := stoppedServer(t)
	_ = os.Symlink("/etc", s.path(dataDir+"/link"))
	s.must("server.reset", "x1", none{})
	if len(s.install) != 0 || !s.did("apt-mark unhold percona-server-mongodb-server") {
		t.Errorf("the programs are still installed: %v", s.install)
	}
	if names, _ := readDirNames(s.path(dataDir)); len(names) != 0 {
		t.Errorf("left in the data folder: %v", names)
	}
	if _, err := os.Stat("/etc"); err != nil {
		t.Error("it followed a link")
	}
	if s.exists(caPath) || s.exists(certPath) {
		t.Error("the certificates are still there")
	}
	receipts := s.ask("status", "x", none{}).Result.(map[string]any)["receipts"].(map[string]any)
	if len(receipts) != 1 || receipts["server.reset"].(map[string]any)["operationId"] != "x1" {
		t.Errorf("receipts: %v", receipts)
	}
	// The same operation again, as after a lost connection, still succeeds.
	s.must("server.reset", "x1", none{})
}

func TestResetKeepsTheDataWhenThePackagesCannotGo(t *testing.T) {
	s := stoppedServer(t)
	s.fail = "apt-get"
	s.refuses("server.reset", none{}, "broken")
	if s.read(dataDir+"/WiredTiger") != "x" || s.install["percona-server-mongodb-server"] == "" {
		t.Error("something is gone after a failure")
	}
}

func TestResetRefusesARunningDatabase(t *testing.T) {
	for _, unit := range []string{"mongod.service", agentUnit} {
		s := stoppedServer(t)
		s.active[unit] = "active"
		s.refuses("server.reset", none{}, "is running")
		if s.read(dataDir+"/WiredTiger") != "x" {
			t.Errorf("%s: the data is gone", unit)
		}
	}
}

func TestResetRefusesAServerThatDbpilotDidNotStop(t *testing.T) {
	s := newServer(t)
	_, _ = s.writeFile(dataDir+"/WiredTiger", []byte("x"), 0o600, 0, 0)
	s.refuses("server.reset", none{}, "did not stop MongoDB")
	if s.read(dataDir+"/WiredTiger") != "x" {
		t.Error("the data is gone")
	}
	// A second reset of an operation that is not the first one has no right to repeat either.
	s = stoppedServer(t)
	s.must("server.reset", "x0", none{})
	s.refuses("server.reset", none{}, "did not stop MongoDB")
}

func TestResetTakesNoArguments(t *testing.T) {
	s := stoppedServer(t)
	s.refuses("server.reset", map[string]string{"path": "/"}, "unknown field")
	if s.read(dataDir+"/WiredTiger") != "x" {
		t.Error("the data is gone")
	}
}
