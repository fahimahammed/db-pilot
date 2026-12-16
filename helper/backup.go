package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	backupPackage    = "percona-backup-mongodb"
	agentUnit        = "pbm-agent.service"
	agentEnvironment = "/etc/default/pbm-agent"
	backupConfig     = configDir + "/backup.yaml"
	restoreState     = stateDir + "/restore.json"
	agentTimeout     = 2 * time.Minute
	longest          = 24 * time.Hour
	// PBM writes the state of a restore to the storage, and that can take some minutes to appear.
	noAnswerTimeout = 10 * time.Minute
)

// Versions that were tested with the MongoDB versions in testedVersions.
var testedBackup = map[string]string{"2.17.1": "2.17.1-1.noble"}

var (
	endpoint     = regexp.MustCompile(`^https://[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$`)
	region       = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	bucketName   = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	prefixName   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	storageKey   = regexp.MustCompile(`^[!-~]{1,256}$`)
	password     = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)
	backupName   = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$`)
	restoreName  = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$`)
	restoreTime  = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$`)
	memberName   = regexp.MustCompile(`^[a-z0-9.-]{1,253}:27017$`)
	agentAddress = regexp.MustCompile(`(?m)^PBM_MONGODB_URI="([^"\n]+)"$`)
)

// Nothing here may tie the agent to mongod: a restore stops mongod, and the agent does the restore.
const agentDropIn = `# Written by dbpilot
[Unit]
After=mongod.service network-online.target
Wants=network-online.target

[Service]
Restart=on-failure
RestartSec=30
`

func installBackup(s *System, c *call) (any, error) {
	var args struct {
		Version string `json:"version"`
	}
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	version, known := testedBackup[args.Version]
	if !known {
		return nil, errors.New("this version of Percona Backup for MongoDB is not on the tested list")
	}
	if s.packageState(mongoPackages[0].name) == "" {
		return nil, errors.New("MongoDB is not installed on this server")
	}
	if err := s.addRepositories("dbpilot-percona-backup", "pbm"); err != nil {
		return nil, err
	}
	if err := s.installPackages([]pkg{{backupPackage, version}}); err != nil {
		return nil, err
	}
	return nil, s.finish(c)
}

type connectArgs struct {
	Password string `json:"password"`
	// Also keep the oplog, so that every second can be restored.
	Archive bool `json:"archive"`
	// This server, as the replica set names it. Agents of other members may not be ready yet.
	Member  string `json:"member"`
	Storage struct {
		Endpoint        string `json:"endpoint"`
		Region          string `json:"region"`
		Bucket          string `json:"bucket"`
		Prefix          string `json:"prefix"`
		AccessKeyID     string `json:"accessKeyId"`
		SecretAccessKey string `json:"secretAccessKey"`
	} `json:"storage"`
}

func (a connectArgs) check() error {
	for _, v := range []struct {
		name, value string
		valid       *regexp.Regexp
	}{
		{"password", a.Password, password}, {"storage address", a.Storage.Endpoint, endpoint}, {"region", a.Storage.Region, region},
		{"bucket", a.Storage.Bucket, bucketName}, {"folder", a.Storage.Prefix, prefixName},
		{"access key", a.Storage.AccessKeyID, storageKey}, {"secret key", a.Storage.SecretAccessKey, storageKey},
	} {
		if !v.valid.MatchString(v.value) {
			return fmt.Errorf("the %s is not valid", v.name)
		}
	}
	if a.Member != "" && !memberName.MatchString(a.Member) {
		return errors.New("the name of this member is not valid")
	}
	return nil
}

func connectBackup(s *System, c *call) (any, error) {
	var args connectArgs
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	if err := args.check(); err != nil {
		return nil, err
	}
	if err := s.connectBackup(args); err != nil {
		// PBM can repeat its configuration in an error.
		text := strings.NewReplacer(args.Password, "[hidden]", args.Storage.SecretAccessKey, "[hidden]").Replace(err.Error())
		return nil, errors.New(text)
	}
	return nil, s.finish(c)
}

func (s *System) connectBackup(args connectArgs) error {
	_, gid, err := s.LookupUser("mongod")
	if err != nil {
		return err
	}
	type object = map[string]any
	// JSON is also YAML. No value can break out of its quotes.
	config, err := json.MarshalIndent(object{
		"storage": object{"type": "s3", "s3": object{
			"region": args.Storage.Region, "endpointUrl": args.Storage.Endpoint, "forcePathStyle": true,
			"bucket": args.Storage.Bucket, "prefix": args.Storage.Prefix,
			"credentials": object{"access-key-id": args.Storage.AccessKeyID, "secret-access-key": args.Storage.SecretAccessKey},
		}},
		"pitr": object{"enabled": args.Archive, "oplogSpanMin": 1},
	}, "", "  ")
	if err != nil {
		return err
	}
	environment := fmt.Sprintf("# Written by dbpilot\nPBM_MONGODB_URI=\"mongodb://dbpilot-backup:%s@127.0.0.1:%d/?authSource=admin&tls=true&tlsCAFile=%s\"\n",
		args.Password, mongoPort, caPath)
	for _, f := range []struct {
		path    string
		content []byte
		mode    os.FileMode
		group   int
	}{
		{agentEnvironment, []byte(environment), 0o600, 0},
		{backupConfig, config, 0o640, gid},
		{"/etc/systemd/system/" + agentUnit + ".d/dbpilot.conf", []byte(agentDropIn), 0o644, 0},
	} {
		if _, err := s.writeFile(f.path, f.content, f.mode, 0, f.group); err != nil {
			return err
		}
	}
	for _, args := range [][]string{{"daemon-reload"}, {"enable", agentUnit}, {"restart", agentUnit}} {
		if _, err := s.run(time.Minute, "systemctl", args...); err != nil {
			return err
		}
	}
	// The agent itself reads the storage for this, so it must be connected first.
	if err := s.waitFor(agentTimeout, func() error {
		_, err := s.pbm(5*time.Minute, "config", "--file="+backupConfig, "--wait")
		return err
	}); err != nil {
		return err
	}
	return s.waitFor(agentTimeout, func() error { return s.agentProblem(args.Member) })
}

func (s *System) waitFor(limit time.Duration, work func() error) error {
	const pause = 5 * time.Second
	for waited := time.Duration(0); ; waited += pause {
		err := work()
		if err == nil || waited >= limit {
			return err
		}
		s.Sleep(pause)
	}
}

// agentProblem returns what PBM says about the agent of one member, or of all, or nil when it is fine.
func (s *System) agentProblem(member string) error {
	out, err := s.pbm(time.Minute, "status", "--out=json")
	if err != nil {
		return err
	}
	var status struct {
		Cluster []struct {
			Nodes []struct {
				Host   string   `json:"host"`
				OK     bool     `json:"ok"`
				Errors []string `json:"errors"`
			} `json:"nodes"`
		} `json:"cluster"`
	}
	if !lastJSON(out, &status) || len(status.Cluster) == 0 || len(status.Cluster[0].Nodes) == 0 {
		return errors.New("PBM did not say how its agent is")
	}
	found := false
	for _, set := range status.Cluster {
		for _, node := range set.Nodes {
			if member != "" && node.Host != member {
				continue
			}
			found = true
			if !node.OK {
				return fmt.Errorf("the backup agent is not ready: %s", strings.Join(node.Errors, ", "))
			}
		}
	}
	if !found {
		return fmt.Errorf("PBM does not know the agent of %s", member)
	}
	return nil
}

// pbm runs as the user of MongoDB, not as root. Its address holds a password, so it is not an argument.
func (s *System) pbm(timeout time.Duration, args ...string) (string, error) {
	data, err := os.ReadFile(s.path(agentEnvironment))
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	address := agentAddress.FindSubmatch(data)
	if address == nil {
		return "", errors.New("this server has no backup storage")
	}
	uid, gid, err := s.LookupUser("mongod")
	if err != nil {
		return "", err
	}
	return s.Run(Cmd{Name: "pbm", Args: args, Env: []string{"PBM_MONGODB_URI=" + string(address[1]), "HOME=/nonexistent"},
		Timeout: timeout, UID: uint32(uid), GID: uint32(gid)})
}

// lastJSON reads the last line that is a JSON object. Warnings can come before it.
func lastJSON(out string, into any) bool {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.HasPrefix(lines[i], "{") && json.Unmarshal([]byte(lines[i]), into) == nil {
			return true
		}
	}
	return false
}

func runBackup(s *System, c *call) (any, error) {
	if err := c.noArgs(); err != nil {
		return nil, err
	}
	out, err := s.pbm(longest, "backup", "--type=physical", "--wait", "--wait-time=23h", "--out=json")
	if err != nil {
		return nil, err
	}
	var made struct {
		Name string `json:"name"`
	}
	if !lastJSON(out, &made) || !backupName.MatchString(made.Name) {
		return nil, errors.New("PBM did not say the name of the backup")
	}
	return nil, s.finishWith(c, made.Name)
}

type restoreArgs struct {
	// Names of the replica sets.
	From string `json:"from"`
	To   string `json:"to"`
	// Exactly one of these. The time is in UTC.
	Time   string `json:"time"`
	Backup string `json:"backup"`
}

type startedRestore struct {
	OperationID string `json:"operationId"`
	Name        string `json:"name"`
}

// restoreBackup replaces all data on this server. The controller allows it only for a new one.
func restoreBackup(s *System, c *call) (any, error) {
	var args restoreArgs
	if err := decode(c.args, &args); err != nil {
		return nil, err
	}
	if !clusterName.MatchString(args.From) || !clusterName.MatchString(args.To) {
		return nil, errors.New("a replica set name is not valid")
	}
	if (args.Time == "") == (args.Backup == "") ||
		(args.Time != "" && !restoreTime.MatchString(args.Time)) || (args.Backup != "" && !backupName.MatchString(args.Backup)) {
		return nil, errors.New("choose one valid time or one backup")
	}
	var started startedRestore
	data, err := os.ReadFile(s.path(restoreState))
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	// After an interruption, the restore that is already running is followed.
	if err != nil || json.Unmarshal(data, &started) != nil || started.OperationID != c.operationID {
		started, err = s.startRestore(c.operationID, args)
		if err != nil {
			return nil, err
		}
	}
	if err := s.followRestore(started.Name); err != nil {
		return nil, err
	}
	// PBM leaves MongoDB off.
	if _, err := s.run(3*time.Minute, "systemctl", "restart", "mongod.service"); err != nil {
		return nil, err
	}
	if err := s.waitForMongo(); err != nil {
		return nil, err
	}
	// The restored data names the storage of the old database. This server must never write there.
	if err := s.stopBackups(); err != nil {
		return nil, err
	}
	if err := s.finishWith(c, started.Name); err != nil {
		return nil, err
	}
	return nil, s.remove(restoreState)
}

func (s *System) startRestore(operationID string, args restoreArgs) (startedRestore, error) {
	none := startedRestore{}
	for _, unit := range []string{"mongod.service", agentUnit} {
		restart, err := s.run(quick, "systemctl", "show", "--property=Restart", "--value", unit)
		if err != nil {
			return none, err
		}
		if value := strings.TrimSpace(restart); value == "always" || value == "on-success" {
			return none, fmt.Errorf("%s has Restart=%s, which would start it during the restore", unit, value)
		}
	}
	if err := s.agentProblem(""); err != nil {
		return none, err
	}
	command := []string{"restore"}
	if args.Time != "" {
		command = append(command, "--time="+args.Time)
	} else {
		command = append(command, args.Backup)
	}
	if args.From != args.To {
		command = append(command, "--replset-remapping="+args.To+"="+args.From)
	}
	out, err := s.pbm(10*time.Minute, append(command, "--yes", "--out=json")...)
	if err != nil {
		return none, err
	}
	started := startedRestore{OperationID: operationID}
	if !lastJSON(out, &started) || !restoreName.MatchString(started.Name) {
		return none, errors.New("PBM did not say the name of the restore")
	}
	data, err := json.Marshal(started)
	if err != nil {
		return none, err
	}
	_, err = s.writeFile(restoreState, data, 0o600, 0, 0)
	return started, err
}

// followRestore asks the storage. No other PBM command may run during a physical restore.
func (s *System) followRestore(name string) error {
	const pause = 5 * time.Second
	silent := time.Duration(0)
	for waited := time.Duration(0); waited < longest; waited += pause {
		out, err := s.pbm(time.Minute, "describe-restore", name, "--config="+backupConfig, "--out=json")
		var state struct {
			Status   string `json:"status"`
			Error    string `json:"error"`
			Replsets []struct {
				Error string `json:"error"`
				Nodes []struct {
					Error string `json:"error"`
				} `json:"nodes"`
			} `json:"replsets"`
		}
		if err != nil || !lastJSON(out, &state) {
			if silent += pause; silent >= noAnswerTimeout {
				return fmt.Errorf("PBM does not say how the restore is: %w", orStopped(err))
			}
			s.Sleep(pause)
			continue
		}
		silent = 0
		switch state.Status {
		case "done":
			return s.waitForStop()
		case "error", "partlyDone":
			reasons := []string{state.Error}
			for _, set := range state.Replsets {
				reasons = append(reasons, set.Error)
				for _, node := range set.Nodes {
					reasons = append(reasons, node.Error)
				}
			}
			return fmt.Errorf("the restore failed, and this server has no usable data now. %s", strings.TrimSpace(strings.Join(reasons, " ")))
		}
		s.Sleep(pause)
	}
	return errors.New("the restore did not end within a day")
}

// waitForStop lets PBM finish its last files after it said that the restore is done. It stops
// MongoDB and then itself. Only a running MongoDB would be a problem.
func (s *System) waitForStop() error {
	stopped := func(unit string) error {
		if state := s.unit("is-active", unit); state == "active" || state == "deactivating" {
			return fmt.Errorf("the restore is done, but %s did not stop", unit)
		}
		return nil
	}
	_ = s.waitFor(2*time.Minute, func() error { return stopped(agentUnit) })
	return s.waitFor(2*time.Minute, func() error { return stopped("mongod.service") })
}

// stopBackups also removes the keys of the storage from this server.
func (s *System) stopBackups() error {
	if s.packageState(backupPackage) != "" {
		if _, err := s.run(time.Minute, "systemctl", "disable", "--now", agentUnit); err != nil {
			return err
		}
	}
	if err := s.remove(agentEnvironment); err != nil {
		return err
	}
	return s.remove(backupConfig)
}
