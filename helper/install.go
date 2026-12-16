package main

import (
	_ "embed"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

//go:embed percona-keyring.gpg
var perconaKeyring []byte

const (
	dataDir       = "/var/lib/mongodb"
	keyringPath   = "/usr/share/keyrings/dbpilot-percona.gpg"
	policyPath    = "/usr/sbin/policy-rc.d"
	policyContent = "#!/bin/sh\n# Written by dbpilot during an installation, so that no service starts by itself.\nexit 101\n"
	aptTimeout    = 14 * time.Minute
)

type pkg struct{ name, version string }

// The versions that belong to each tested MongoDB version. The caller can only choose a key.
var testedVersions = map[string][]pkg{
	"8.0.40-17": {
		{"percona-server-mongodb-server", "8.0.40-17.noble"},
		{"percona-server-mongodb-tools", "100.20.1-2.noble"},
		{"percona-mongodb-mongosh", "2.14.3.noble"},
		{"percona-telemetry-agent", "1.0.22-1.noble"},
	},
}

var mongoPackages = testedVersions["8.0.40-17"]

const sysctlContent = `# Written by dbpilot
vm.swappiness = 1
net.ipv4.tcp_keepalive_time = 120
`

// MongoDB can crash on kernels 6.19 to 7.0.13. Only 6.8 is tested, so apt may install no other.
const kernelPin = `# Written by dbpilot. MongoDB can crash on newer kernels, so this server stays on 6.8.
Package: linux-aws linux-image-aws linux-headers-aws linux-generic-hwe-24.04* linux-image-generic-hwe-24.04* linux-virtual-hwe-24.04* linux-image-virtual-hwe-24.04* /^linux-(image|image-unsigned|modules)-(6\.([0-79]|[1-9][0-9])|[7-9]|[1-9][0-9])[.-]/
Pin: release *
Pin-Priority: -1
`

const unattendedContent = `// Written by dbpilot. MongoDB is updated only by dbpilot.
Unattended-Upgrade::Package-Blacklist { "percona-"; };
`

func (s *System) requireKernel() error {
	out, err := s.run(quick, "uname", "-r")
	if err != nil {
		return err
	}
	if kernel := strings.TrimSpace(out); !strings.HasPrefix(kernel, "6.8.") {
		return fmt.Errorf("kernel %s is not tested with MongoDB. Start this server with kernel 6.8", kernel)
	}
	return nil
}

func (s *System) apt(args ...string) error {
	_, err := s.Run(Cmd{
		Name:    "apt-get",
		Args:    append([]string{"-o", "DPkg::Lock::Timeout=300", "-o", "Dpkg::Options::=--force-confold"}, args...),
		Env:     []string{"DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1", "PERCONA_TELEMETRY_DISABLE=1"},
		Timeout: aptTimeout,
	})
	return err
}

func prepareSystem(s *System, c *call) (any, error) {
	if err := c.noArgs(); err != nil {
		return nil, err
	}
	if err := s.requireKernel(); err != nil {
		return nil, err
	}
	ufw, _ := os.ReadFile(s.path("/etc/ufw/ufw.conf"))
	if strings.Contains(string(ufw), "ENABLED=yes") {
		return nil, errors.New("the ufw firewall is active and would conflict with dbpilot. Run: sudo ufw disable")
	}
	for path, content := range map[string]string{
		"/etc/sysctl.d/60-dbpilot.conf":            sysctlContent,
		"/etc/apt/preferences.d/dbpilot-kernel":    kernelPin,
		"/etc/apt/apt.conf.d/60dbpilot-unattended": unattendedContent,
	} {
		if _, err := s.writeFile(path, []byte(content), 0o644, 0, 0); err != nil {
			return nil, err
		}
	}
	if _, err := s.run(quick, "sysctl", "-p", "/etc/sysctl.d/60-dbpilot.conf"); err != nil {
		return nil, err
	}
	if err := s.apt("update"); err != nil {
		return nil, err
	}
	if err := s.apt("install", "-y", "--no-install-recommends", "nftables", "logrotate"); err != nil {
		return nil, err
	}
	return nil, s.finish(c)
}

func installMongo(s *System, c *call) (any, error) {
	var args struct {
		Version string `json:"version"`
	}
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	packages, known := testedVersions[args.Version]
	if !known {
		return nil, errors.New("this MongoDB version is not on the tested list")
	}
	if err := s.requireKernel(); err != nil {
		return nil, err
	}
	if s.packageState(packages[0].name) == "" {
		names, err := readDirNames(s.path(dataDir))
		if err != nil {
			return nil, err
		}
		for _, name := range names {
			if name != "lost+found" {
				return nil, fmt.Errorf("%s is not empty. Use a new server, so that existing data stays safe", dataDir)
			}
		}
	}

	if err := s.addRepositories("dbpilot-percona", "psmdb-80", "telemetry"); err != nil {
		return nil, err
	}
	// MongoDB needs this package, but it must not report to anyone. Its installer starts it
	// directly, so it is masked before it arrives.
	if err := s.mask("percona-telemetry-agent.service"); err != nil {
		return nil, err
	}

	if err := s.installPackages(packages); err != nil {
		return nil, err
	}
	return nil, s.finish(c)
}

func (s *System) addRepositories(file string, repositories ...string) error {
	if _, err := s.writeFile(keyringPath, perconaKeyring, 0o644, 0, 0); err != nil {
		return err
	}
	var sources strings.Builder
	sources.WriteString("# Written by dbpilot\n")
	for _, repository := range repositories {
		fmt.Fprintf(&sources, "deb [arch=%s signed-by=%s] https://repo.percona.com/%s/apt noble main\n", s.Arch, keyringPath, repository)
	}
	_, err := s.writeFile("/etc/apt/sources.list.d/"+file+".list", []byte(sources.String()), 0o644, 0, 0)
	return err
}

// installPackages installs exactly these versions, starts no service, and stops later updates.
func (s *System) installPackages(packages []pkg) error {
	// Finish what an interrupted installation left behind.
	if _, err := s.Run(Cmd{Name: "dpkg", Args: []string{"--configure", "-a", "--force-confold"},
		Env: []string{"DEBIAN_FRONTEND=noninteractive", "PERCONA_TELEMETRY_DISABLE=1"}, Timeout: aptTimeout}); err != nil {
		return err
	}
	if err := s.apt("update"); err != nil {
		return err
	}
	allowServices, err := s.blockServiceStarts()
	if err != nil {
		return err
	}
	install := []string{"install", "-y", "--no-install-recommends"}
	hold := []string{"hold"}
	for _, p := range packages {
		install = append(install, p.name+"="+p.version)
		hold = append(hold, p.name)
	}
	err = s.apt(install...)
	if allowErr := allowServices(); err == nil {
		err = allowErr
	}
	if err != nil {
		return err
	}
	_, err = s.run(quick, "apt-mark", hold...)
	return err
}

// blockServiceStarts keeps mongod off until its login and firewall are ready.
func (s *System) blockServiceStarts() (func() error, error) {
	old, err := os.ReadFile(s.path(policyPath))
	if err == nil && string(old) != policyContent {
		return nil, fmt.Errorf("%s exists and was not written by dbpilot. Remove it first", policyPath)
	}
	if _, err := s.writeFile(policyPath, []byte(policyContent), 0o755, 0, 0); err != nil {
		return nil, err
	}
	return func() error { return s.remove(policyPath) }, nil
}

func (s *System) mask(unit string) error {
	link := "/etc/systemd/system/" + unit
	if target, err := os.Readlink(s.path(link)); err == nil && target == "/dev/null" {
		return nil
	}
	if s.exists(link) {
		return fmt.Errorf("%s exists and was not written by dbpilot. Remove it first", link)
	}
	if err := os.MkdirAll(s.path("/etc/systemd/system"), 0o755); err != nil {
		return err
	}
	if err := os.Symlink("/dev/null", s.path(link)); err != nil {
		return err
	}
	_, err := s.run(quick, "systemctl", "daemon-reload")
	return err
}
