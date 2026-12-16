package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	mongoPort    = 27017
	caPath       = configDir + "/tls/ca.pem"
	certPath     = configDir + "/tls/server.pem"
	mongodConf   = "/etc/mongod.conf"
	hostsMarker  = "# dbpilot"
	hostsPath    = configDir + "/hosts"
	startTimeout = 90 * time.Second
)

var (
	clusterName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	hostName    = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
	database    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,63}$`)
)

// After network-online: MongoDB stops if its address does not exist yet when it starts.
const mongodDropIn = `# Written by dbpilot
[Unit]
Requires=` + bootUnit + `
After=` + bootUnit + ` network-online.target
Wants=network-online.target
RequiresMountsFor=` + dataDir + `

[Service]
# Some providers write /etc/hosts again at every boot.
ExecStartPre=+/bin/sh -c 'grep -vxFf /etc/hosts ` + hostsPath + ` >> /etc/hosts || true'
Restart=on-failure
RestartSec=5
`

const logrotateContent = `# Written by dbpilot
/var/log/mongodb/mongod.log {
  daily
  maxsize 200M
  rotate 7
  compress
  delaycompress
  missingok
  notifempty
  create 0600 mongod mongod
  su mongod mongod
  postrotate
    /usr/bin/systemctl kill --signal=SIGUSR1 --kill-whom=main mongod.service || true
  endscript
}
`

type configureArgs struct {
	ClusterID   string `json:"clusterId"`
	ReplicaSet  string `json:"replicaSet"`
	Address     string `json:"address"`
	Hostname    string `json:"hostname"`
	CA          string `json:"ca"`
	Certificate string `json:"certificate"`
	Connections int    `json:"maxConnections"`
	// The other members, when they have names. They find each other at these private addresses.
	Hosts []memberHost `json:"hosts"`
}

type memberHost struct {
	Address  string `json:"address"`
	Hostname string `json:"hostname"`
}

const maxMembers = 50

func (a configureArgs) check(s *System) error {
	if !clusterName.MatchString(a.ReplicaSet) {
		return errors.New("the replica set name is not valid")
	}
	if a.Hostname != "" && (len(a.Hostname) > 253 || !hostName.MatchString(a.Hostname)) {
		return errors.New("the host name is not valid")
	}
	if a.Connections < 50 || a.Connections > 64000 {
		return errors.New("the connection limit must be from 50 to 64000")
	}
	address, err := netip.ParseAddr(a.Address)
	if err != nil || !address.Is4() || address.IsLoopback() || address.IsUnspecified() {
		return errors.New("the address must be an IPv4 address of this server")
	}
	addresses, err := s.Addresses()
	if err != nil {
		return err
	}
	if len(a.Hosts) >= maxMembers {
		return errors.New("there are too many members")
	}
	for _, other := range a.Hosts {
		if len(other.Hostname) > 253 || !hostName.MatchString(other.Hostname) {
			return errors.New("the name of another member is not valid")
		}
		ip, err := netip.ParseAddr(other.Address)
		if err != nil || !ip.Is4() || ip.IsLoopback() || ip.IsUnspecified() {
			return errors.New("the address of another member is not valid")
		}
	}
	found := false
	for _, own := range addresses {
		found = found || own.Unmap() == address
	}
	if !found {
		return fmt.Errorf("this server has no network interface with the address %s. Use its private address", a.Address)
	}
	return checkCertificate(a.CA, a.Certificate, a.Address, a.Hostname)
}

func checkCertificate(ca, certificate, address, hostname string) error {
	block, rest := pem.Decode([]byte(ca))
	if block == nil || block.Type != "CERTIFICATE" || strings.TrimSpace(string(rest)) != "" {
		return errors.New("the CA is not one PEM certificate")
	}
	authority, err := x509.ParseCertificate(block.Bytes)
	if err != nil || !authority.IsCA {
		return errors.New("the CA is not a CA certificate")
	}
	pair, err := tls.X509KeyPair([]byte(certificate), []byte(certificate))
	if err != nil {
		return errors.New("the certificate and its private key do not belong together")
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return errors.New("the certificate cannot be read")
	}
	roots := x509.NewCertPool()
	roots.AddCert(authority)
	names := []string{"127.0.0.1", address}
	if hostname != "" {
		names = append(names, hostname)
	}
	for _, name := range names {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: name,
			KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}); err != nil {
			return fmt.Errorf("the certificate is not valid for %s", name)
		}
	}
	return nil
}

// mongodConfig is JSON, which is also YAML. No value can break out of its quotes.
func mongodConfig(a configureArgs) ([]byte, error) {
	type object = map[string]any
	body, err := json.MarshalIndent(object{
		"storage":   object{"dbPath": dataDir},
		"systemLog": object{"destination": "file", "path": "/var/log/mongodb/mongod.log", "logAppend": true, "logRotate": "reopen"},
		"net": object{
			"port": mongoPort, "bindIp": "127.0.0.1," + a.Address, "maxIncomingConnections": a.Connections,
			"tls": object{
				"mode": "requireTLS", "certificateKeyFile": certPath, "CAFile": caPath,
				// Applications log in with a password. Members use their certificate.
				"allowConnectionsWithoutCertificates": true,
				"disabledProtocols":                   "TLS1_0,TLS1_1",
			},
		},
		"security":    object{"authorization": "enabled", "clusterAuthMode": "x509"},
		"replication": object{"replSetName": a.ReplicaSet},
	}, "", "  ")
	return append([]byte("# Written by dbpilot. Changes made here are lost.\n"), append(body, '\n')...), err
}

func configureMongo(s *System, c *call) (any, error) {
	var args configureArgs
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	if err := args.check(s); err != nil {
		return nil, err
	}
	if s.unit("is-active", bootUnit) != "active" || !s.exists(rulesPath) {
		return nil, errors.New("the firewall is not active, so MongoDB may not use the network yet")
	}
	_, gid, err := s.LookupUser("mongod")
	if err != nil {
		return nil, err
	}
	config, err := mongodConfig(args)
	if err != nil {
		return nil, err
	}

	restart := false
	for _, f := range []struct {
		path    string
		content []byte
		mode    os.FileMode
		group   int
		// Other changes need no restart: certificates are read again on request.
		restart bool
	}{
		{caPath, []byte(args.CA), 0o644, 0, true},
		{certPath, []byte(args.Certificate), 0o640, gid, false},
		{mongodConf, config, 0o644, 0, true},
		{"/etc/systemd/system/mongod.service.d/dbpilot.conf", []byte(mongodDropIn), 0o644, 0, false},
		{"/etc/logrotate.d/dbpilot-mongod", []byte(logrotateContent), 0o644, 0, false},
	} {
		changed, err := s.writeFile(f.path, f.content, f.mode, 0, f.group)
		if err != nil {
			return nil, err
		}
		restart = restart || (changed && f.restart)
	}
	if err := s.setHosts(append([]memberHost{{args.Address, args.Hostname}}, args.Hosts...)); err != nil {
		return nil, err
	}
	if _, err := s.run(quick, "systemctl", "daemon-reload"); err != nil {
		return nil, err
	}
	if _, err := s.run(quick, "systemctl", "enable", "mongod.service"); err != nil {
		return nil, err
	}
	// A crash between writing and restarting must not leave the old settings running.
	previous, err := s.readReceipt(c.op)
	if err != nil {
		return nil, err
	}
	unfinished := s.exists(stateDir + "/restart-needed")
	if restart || unfinished || previous == nil || s.unit("is-active", "mongod.service") != "active" {
		if _, err := s.writeFile(stateDir+"/restart-needed", nil, 0o600, 0, 0); err != nil {
			return nil, err
		}
		if _, err := s.run(3*time.Minute, "systemctl", "restart", "mongod.service"); err != nil {
			return nil, err
		}
		if err := s.waitForMongo(); err != nil {
			return nil, err
		}
		if err := s.remove(stateDir + "/restart-needed"); err != nil {
			return nil, err
		}
	}
	return nil, s.finish(c)
}

func (s *System) waitForMongo() error {
	for waited := time.Duration(0); waited < startTimeout; waited += time.Second {
		if s.Dial(fmt.Sprintf("127.0.0.1:%d", mongoPort)) == nil {
			return nil
		}
		if state := s.unit("is-active", "mongod.service"); state == "failed" {
			break
		}
		s.Sleep(time.Second)
	}
	return fmt.Errorf("MongoDB did not start. %s", s.mongoErrors())
}

// mongoErrors returns what MongoDB logged as errors. Its messages hold no passwords.
func (s *System) mongoErrors() string {
	f, err := os.Open(s.path("/var/log/mongodb/mongod.log"))
	if err != nil {
		return "It wrote no log"
	}
	defer f.Close()
	if info, err := f.Stat(); err == nil && info.Size() > outputLimit {
		_, _ = f.Seek(-outputLimit, io.SeekEnd)
	}
	data, _ := io.ReadAll(io.LimitReader(f, outputLimit))
	var found []string
	for _, line := range strings.Split(string(data), "\n") {
		var entry struct {
			Severity string          `json:"s"`
			Message  string          `json:"msg"`
			Attr     json.RawMessage `json:"attr"`
		}
		if json.Unmarshal([]byte(line), &entry) == nil && (entry.Severity == "E" || entry.Severity == "F") {
			found = append(found, strings.TrimSpace(entry.Message+" "+string(entry.Attr)))
		}
	}
	if len(found) == 0 {
		return "Its log shows no error"
	}
	return "Its log says: " + lastLines(strings.Join(found, "\n"), 4)
}

// setHosts lets the members find themselves and each other by name, also when DNS is slow or away.
func (s *System) setHosts(members []memberHost) error {
	data, err := os.ReadFile(s.path("/etc/hosts"))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	var lines []string
	for _, line := range strings.Split(strings.TrimRight(string(data), "\n"), "\n") {
		if !strings.HasSuffix(line, hostsMarker) {
			lines = append(lines, line)
		}
	}
	own := ""
	for _, m := range members {
		if m.Hostname != "" {
			line := fmt.Sprintf("%s %s %s", m.Address, m.Hostname, hostsMarker)
			lines = append(lines, line)
			own += line + "\n"
		}
	}
	if _, err := s.writeFile(hostsPath, []byte(own), 0o644, 0, 0); err != nil {
		return err
	}
	content := strings.Join(lines, "\n") + "\n"
	if content == string(data) {
		return nil
	}
	_, err = s.writeFile("/etc/hosts", []byte(content), 0o644, 0, 0)
	return err
}

// retireMongo stops MongoDB for good. The data stays on the disk.
func retireMongo(s *System, c *call) (any, error) {
	if err := c.noArgs(); err != nil {
		return nil, err
	}
	if s.packageState(mongoPackages[0].name) != "" {
		if _, err := s.run(3*time.Minute, "systemctl", "disable", "--now", "mongod.service"); err != nil {
			return nil, err
		}
	}
	if err := s.stopBackups(); err != nil {
		return nil, err
	}
	if err := s.setHosts(nil); err != nil {
		return nil, err
	}
	return nil, s.finish(c)
}

type importArgs struct {
	URI   string `json:"uri"`
	From  string `json:"from"`
	To    string `json:"to"`
	Bytes int64  `json:"bytes"`
	Gzip  bool   `json:"gzip"`
}

// The address is checked as a whole, so mongorestore can only talk to this server.
var importURI = regexp.MustCompile(`^mongodb://[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{16,128}@127\.0\.0\.1:27017/\?tls=true&tlsCAFile=` +
	regexp.QuoteMeta(caPath) + `&authSource=admin&directConnection=true$`)

// importArchive restores a mongodump archive that follows the request. It runs as `nobody`, with a
// database user that can change only the new database.
func importArchive(s *System, c *call) (any, error) {
	var args importArgs
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	if !database.MatchString(args.From) || !database.MatchString(args.To) {
		return nil, errors.New("a database name is not valid")
	}
	if args.To == "admin" || args.To == "local" || args.To == "config" {
		return nil, errors.New("this database belongs to MongoDB")
	}
	if !importURI.MatchString(args.URI) {
		return nil, errors.New("the MongoDB address is not valid")
	}
	if args.Bytes < 1 {
		return nil, errors.New("the archive is empty")
	}
	uid, gid, err := s.LookupUser("nobody")
	if err != nil {
		return nil, err
	}
	config := "/run/dbpilot/import.yaml"
	content, err := json.Marshal(map[string]string{"uri": args.URI})
	if err != nil {
		return nil, err
	}
	if _, err := s.writeFile(config, content, 0o400, uid, gid); err != nil {
		return nil, err
	}
	defer func() { _ = s.remove(config) }()

	body := &counter{from: io.LimitReader(c.body, args.Bytes)}
	restore := []string{"--config=" + config, "--archive", "--nsInclude=" + args.From + ".*",
		"--nsFrom=" + args.From + ".*", "--nsTo=" + args.To + ".*", "--stopOnError"}
	if args.Gzip {
		restore = append(restore, "--gzip")
	}
	_, err = s.Run(Cmd{Name: "mongorestore", Args: restore, Stdin: body, Timeout: 24 * time.Hour,
		UID: uint32(uid), GID: uint32(gid)})
	if body.n < args.Bytes {
		return nil, fmt.Errorf("only %d of %d bytes were used. %w", body.n, args.Bytes, orStopped(err))
	}
	if err != nil {
		return nil, err
	}
	return nil, s.finish(c)
}

func orStopped(err error) error {
	if err != nil {
		return err
	}
	return errors.New("the archive ended early")
}

type counter struct {
	from io.Reader
	n    int64
}

func (c *counter) Read(p []byte) (int, error) {
	n, err := c.from.Read(p)
	c.n += int64(n)
	return n, err
}
