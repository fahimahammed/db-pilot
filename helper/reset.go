package main

import (
	"errors"
	"os"
	"path/filepath"
)

const resetOp = "server.reset"

// resetServer makes a server that held a deleted database like a new one. It removes the MongoDB
// programs, the data that MongoDB wrote, the certificates and the receipts of earlier work. The
// firewall and the helper stay.
//
// It refuses unless dbpilot itself retired MongoDB on this server, and MongoDB and the backup agent
// are stopped. A running database is never touched, even when the controller asks.
func resetServer(s *System, c *call) (any, error) {
	if err := c.noArgs(); err != nil {
		return nil, err
	}
	// The same operation again, after a lost connection, finishes what it started.
	previous, err := s.readReceipt(resetOp)
	if err != nil {
		return nil, err
	}
	retry := previous != nil && previous.OperationID == c.operationID
	if !retry && !s.exists(receiptPath("mongodb.retire")) {
		return nil, errors.New("dbpilot did not stop MongoDB on this server, so its data is not touched")
	}
	for _, unit := range []string{"mongod.service", agentUnit} {
		if s.unit("is-active", unit) == "active" {
			return nil, errors.New(unit + " is running, so nothing is removed")
		}
	}

	// The programs go first. A failure here leaves the data as it was.
	if err := s.removePackages(); err != nil {
		return nil, err
	}
	if err := s.emptyDir(dataDir); err != nil {
		return nil, err
	}
	for _, path := range []string{
		caPath, certPath, "/run/dbpilot/import.yaml", "/etc/systemd/system/mongod.service.d/dbpilot.conf", "/etc/logrotate.d/dbpilot-mongod",
	} {
		if err := s.remove(path); err != nil {
			return nil, err
		}
	}
	// The receipts of this operation and of the retirement go last, so that a crash leaves a way to finish.
	// Read from the folder: the list of operations refers to this function.
	files, err := readDirNames(s.path(stateDir + "/receipts"))
	if err != nil {
		return nil, err
	}
	for _, file := range files {
		if file == resetOp+".json" || file == "mongodb.retire.json" {
			continue
		}
		if err := s.remove(stateDir + "/receipts/" + file); err != nil {
			return nil, err
		}
	}
	for _, path := range []string{stateDir + "/restart-needed", restoreState} {
		if err := s.remove(path); err != nil {
			return nil, err
		}
	}
	if err := s.finish(c); err != nil {
		return nil, err
	}
	return nil, s.remove(receiptPath("mongodb.retire"))
}

// removePackages removes the programs that dbpilot installed. They are held, so the hold goes first.
// Packages that are not there are left out, because apt refuses a name that it does not know.
func (s *System) removePackages() error {
	var names []string
	for _, p := range append(append([]pkg{}, mongoPackages...), pkg{name: backupPackage}) {
		if s.packageState(p.name) != "" {
			names = append(names, p.name)
		}
	}
	if len(names) == 0 {
		return nil
	}
	if _, err := s.run(quick, "apt-mark", append([]string{"unhold"}, names...)...); err != nil {
		return err
	}
	if err := s.apt(append([]string{"purge", "-y"}, names...)...); err != nil {
		return err
	}
	_, err := s.run(quick, "systemctl", "daemon-reload")
	return err
}

// emptyDir removes what is inside a folder and keeps the folder, which can be a mounted disk.
// A link inside is removed itself and never followed.
func (s *System) emptyDir(dir string) error {
	names, err := readDirNames(s.path(dir))
	if err != nil {
		return err
	}
	for _, name := range names {
		if name == "lost+found" {
			continue
		}
		if err := os.RemoveAll(filepath.Join(s.path(dir), name)); err != nil {
			return err
		}
	}
	return nil
}
