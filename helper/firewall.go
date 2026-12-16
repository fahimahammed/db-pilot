package main

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"strings"
)

const (
	rulesPath    = configDir + "/firewall.nft"
	nextPath     = configDir + "/firewall.next.nft"
	previousPath = stateDir + "/firewall.previous.nft"
	pendingOp    = "firewall.pending"
	rollbackUnit = "dbpilot-firewall-rollback"
	bootUnit     = "dbpilot-firewall.service"
	// Works also when the table does not exist yet. The whole file is applied in one step.
	replaceTable = "table inet dbpilot\ndelete table inet dbpilot\n"
	maxRules     = 500
)

const bootUnitContent = `# Written by dbpilot
[Unit]
Description=dbpilot firewall
Wants=network-pre.target
Before=network-pre.target mongod.service
After=nftables.service
DefaultDependencies=no
Conflicts=shutdown.target
After=local-fs.target
Before=shutdown.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f ` + rulesPath + `

[Install]
WantedBy=multi-user.target
`

type firewallArgs struct {
	SSH struct {
		Port int      `json:"port"`
		From []string `json:"from"`
	} `json:"ssh"`
	Clients []string `json:"clients"`
}

func firewallRules(args firewallArgs) (string, error) {
	if args.SSH.Port < 1 || args.SSH.Port > 65535 || args.SSH.Port == mongoPort {
		return "", errors.New("the SSH port is not valid")
	}
	if len(args.SSH.From) == 0 {
		return "", errors.New("nobody would be able to log in over SSH")
	}
	if len(args.SSH.From)+len(args.Clients) > maxRules {
		return "", fmt.Errorf("at most %d addresses are possible", maxRules)
	}
	var b strings.Builder
	accept := func(from []string, port int, only4 bool) error {
		for _, text := range from {
			p, err := netip.ParsePrefix(text)
			if err != nil || p != p.Masked() || p.Addr().Is4In6() {
				return errors.New("an address is not a valid network, such as 10.0.0.5/32")
			}
			family := "ip"
			if p.Addr().Is6() {
				if only4 {
					return errors.New("clients need an IPv4 address")
				}
				family = "ip6"
			}
			if p.Bits() == 0 {
				fmt.Fprintf(&b, "    meta nfproto %s tcp dport %d accept\n", map[string]string{"ip": "ipv4", "ip6": "ipv6"}[family], port)
			} else {
				fmt.Fprintf(&b, "    %s saddr %s tcp dport %d accept\n", family, p, port)
			}
		}
		return nil
	}
	b.WriteString(replaceTable)
	b.WriteString("table inet dbpilot {\n  chain input {\n    type filter hook input priority 0; policy drop;\n    iif \"lo\" accept\n")
	// Before the rule for open connections, so that a removed client is cut off at once.
	if err := accept(args.Clients, mongoPort, true); err != nil {
		return "", err
	}
	fmt.Fprintf(&b, "    tcp dport %d drop\n", mongoPort)
	b.WriteString("    ct state established,related accept\n    ct state invalid drop\n")
	b.WriteString("    meta l4proto { icmp, ipv6-icmp } accept\n")
	b.WriteString("    udp sport 67 udp dport 68 accept\n    udp dport 546 accept\n")
	if err := accept(args.SSH.From, args.SSH.Port, false); err != nil {
		return "", err
	}
	b.WriteString("  }\n}\n")
	return b.String(), nil
}

// applyFirewall uses new rules for 60 seconds. They stay only if firewall.confirm arrives in time,
// which it can do only through the new rules.
func applyFirewall(s *System, c *call) (any, error) {
	var args firewallArgs
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	rules, err := firewallRules(args)
	if err != nil {
		return nil, err
	}
	previous := replaceTable
	if saved, err := os.ReadFile(s.path(rulesPath)); err == nil {
		previous = string(saved)
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	if _, err := s.writeFile(nextPath, []byte(rules), 0o600, 0, 0); err != nil {
		return nil, err
	}
	if _, err := s.run(quick, "nft", "-c", "-f", nextPath); err != nil {
		return nil, err
	}
	s.stopRollback()
	if _, err := s.writeFile(previousPath, []byte(previous), 0o600, 0, 0); err != nil {
		return nil, err
	}
	if err := s.saveReceipt(pendingOp, receipt{OperationID: c.operationID, ArgsSHA256: c.argsHash(), At: s.Now().UTC()}); err != nil {
		return nil, err
	}
	if _, err := s.run(quick, "systemd-run", "--quiet", "--collect", "--unit="+rollbackUnit, "--on-active=60s",
		"--timer-property=AccuracySec=1s", "/usr/sbin/nft", "-f", previousPath); err != nil {
		return nil, err
	}
	if _, err := s.run(quick, "nft", "-f", nextPath); err != nil {
		return nil, err
	}
	return nil, nil
}

func confirmFirewall(s *System, c *call) (any, error) {
	if err := c.noArgs(); err != nil {
		return nil, err
	}
	pending, err := s.readReceipt(pendingOp)
	if err != nil {
		return nil, err
	}
	if pending == nil || pending.OperationID != c.operationID {
		return nil, errors.New("this operation has no new rules to confirm")
	}
	if s.unit("is-active", rollbackUnit+".timer") != "active" {
		return nil, errors.New("the new rules were not confirmed within 60 seconds, so they were undone")
	}
	s.stopRollback()
	// The timer can fire between the question and the stop, so the new rules are loaded once more.
	if _, err := s.run(quick, "nft", "-f", nextPath); err != nil {
		return nil, err
	}
	rules, err := os.ReadFile(s.path(nextPath))
	if err != nil {
		return nil, err
	}
	if _, err := s.writeFile(rulesPath, rules, 0o600, 0, 0); err != nil {
		return nil, err
	}
	if _, err := s.writeFile("/etc/systemd/system/"+bootUnit, []byte(bootUnitContent), 0o644, 0, 0); err != nil {
		return nil, err
	}
	if _, err := s.run(quick, "systemctl", "daemon-reload"); err != nil {
		return nil, err
	}
	// Started too, because mongod requires it. It loads the same rules again.
	if _, err := s.run(quick, "systemctl", "enable", "--now", bootUnit); err != nil {
		return nil, err
	}
	if err := s.remove(receiptPath(pendingOp)); err != nil {
		return nil, err
	}
	return nil, s.saveReceipt("firewall.apply", *pending)
}

func (s *System) stopRollback() {
	// An error only means that there is no timer.
	_, _ = s.run(quick, "systemctl", "stop", rollbackUnit+".timer", rollbackUnit+".service")
}
