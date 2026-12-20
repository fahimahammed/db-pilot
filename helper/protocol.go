package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
)

const (
	protocol     = 1
	requestLimit = 1 << 20
)

type request struct {
	Protocol    int             `json:"protocol"`
	OperationID string          `json:"operationId"`
	Op          string          `json:"op"`
	Args        json.RawMessage `json:"args"`
}

type response struct {
	Protocol int    `json:"protocol"`
	OK       bool   `json:"ok"`
	Result   any    `json:"result,omitempty"`
	Error    string `json:"error,omitempty"`
}

// call is one checked request. `body` is what follows the request line, which only an import uses.
type call struct {
	operationID string
	op          string
	args        json.RawMessage
	body        io.Reader
}

// The complete list of what dbpilot can do as root.
var operations = map[string]func(*System, *call) (any, error){
	"system.prepare":    prepareSystem,
	"mongodb.install":   installMongo,
	"mongodb.configure": configureMongo,
	"mongodb.retire":    retireMongo,
	"server.reset":      resetServer,
	"mongodb.import":    importArchive,
	"firewall.apply":    applyFirewall,
	"firewall.confirm":  confirmFirewall,
	"backup.install":    installBackup,
	"backup.connect":    connectBackup,
	"backup.run":        runBackup,
	"backup.restore":    restoreBackup,
}

var operationID = regexp.MustCompile(`^[0-9a-zA-Z-]{1,64}$`)

func readRequest(in *bufio.Reader) (*call, error) {
	line, err := readLine(in)
	if err != nil {
		return nil, err
	}
	var r request
	if err := decode(line, &r); err != nil {
		return nil, fmt.Errorf("the request is not valid: %w", err)
	}
	if r.Protocol != protocol {
		return nil, fmt.Errorf("protocol %d is not supported, this helper speaks %d", r.Protocol, protocol)
	}
	if !operationID.MatchString(r.OperationID) {
		return nil, errors.New("the operation id is not valid")
	}
	return &call{operationID: r.OperationID, op: r.Op, args: r.Args, body: in}, nil
}

func readLine(in *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, err := in.ReadSlice('\n')
		line = append(line, part...)
		if len(line) > requestLimit {
			return nil, errors.New("the request is too large")
		}
		if err == nil || errors.Is(err, io.EOF) {
			return line, nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
	}
}

// decode refuses unknown fields and anything after the document.
func decode(data []byte, into any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(into); err != nil {
		// The text of a decoding error can repeat input, and input can be a key.
		return errors.New("unknown field or wrong type")
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return errors.New("extra data after the document")
	}
	return nil
}

func (c *call) argsHash() string {
	sum := sha256.Sum256(c.args)
	return hex.EncodeToString(sum[:])
}

func handle(s *System, in *bufio.Reader) (any, error) {
	c, err := readRequest(in)
	if err != nil {
		return nil, err
	}
	if c.op == "status" {
		return readStatus(s)
	}
	// Reading changes nothing, so it needs no lock and works while an operation runs.
	if c.op == "logs.read" {
		return readLogs(s, c)
	}
	run, known := operations[c.op]
	if !known {
		return nil, errors.New("unknown operation")
	}
	unlock, err := s.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	if err := s.refuseChangedRepeat(c); err != nil {
		return nil, err
	}
	result, err := run(s, c)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", c.op, err)
	}
	return result, nil
}

// noArgs is for operations that take none.
func (c *call) noArgs() error {
	var none struct{}
	return decode(c.args, &none)
}
