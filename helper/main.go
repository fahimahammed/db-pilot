// The only way dbpilot gets root on a database server. It reads one request from stdin, does one
// operation from a fixed list, writes one answer to stdout, and exits. It assumes that the caller
// may be hacked.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
)

func main() {
	// Work that has started is finished, also when the connection of the caller is lost.
	signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	syscall.Umask(0o022)
	if len(os.Args) != 1 {
		fmt.Fprintln(os.Stderr, "dbpilot-helper takes no arguments")
		os.Exit(2)
	}
	if os.Geteuid() != 0 {
		fmt.Fprintln(os.Stderr, "dbpilot-helper must run as root")
		os.Exit(2)
	}
	serve(realSystem(), os.Stdin, os.Stdout)
}

func serve(s *System, in io.Reader, out io.Writer) {
	answer := response{Protocol: protocol}
	input := bufio.NewReaderSize(in, 64*1024)
	result, err := handle(s, input)
	if err != nil {
		answer.Error = err.Error()
	} else {
		answer.OK, answer.Result = true, result
	}
	_ = json.NewEncoder(out).Encode(answer)
}
