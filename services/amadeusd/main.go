package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "post" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		os.Exit(posttool.Run(ctx, os.Args[2:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "read-thread" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		os.Exit(posttool.RunReadThread(ctx, os.Args[2:], os.Getenv, os.Stdout, os.Stderr))
	}
	filename := flag.String("config", "", "Amadeus configuration (default "+startup.DefaultFile+")")
	managed := flag.Bool("managed", false, "Coordinate startup and shutdown with the launcher")
	checkEnvironment := flag.Bool("check-environment", false, "Check operating-system execution identity and exit")
	flag.Parse()
	if flag.NArg() != 0 {
		log.Fatal("Unexpected positional arguments")
	}
	if *checkEnvironment && flag.NFlag() != 1 {
		log.Fatal("-check-environment cannot be combined with other options")
	}
	if err := process.CheckExecutionIdentity(); err != nil {
		log.Fatal(err)
	}
	if *checkEnvironment {
		return
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	config, err := startup.Load(*filename)
	if err != nil {
		log.Fatal(err)
	}
	var launcherDone <-chan error
	if *managed {
		launcherDone, err = waitForLauncher(ctx, config.Addr)
		if err != nil {
			log.Fatal(err)
		}
		if launcherDone == nil {
			return
		}
	}
	if err := runLocal(ctx, config, launcherDone); err != nil && !errors.Is(err, context.Canceled) {
		log.Fatalf("amadeusd: %v", err)
	}
}

// The launcher registers the address before the daemon opens any stores or
// serves HTTP. After acknowledging registration, it keeps stdin open until stop.
func waitForLauncher(ctx context.Context, addr string) (<-chan error, error) {
	if _, err := fmt.Fprintln(os.Stdout, addr); err != nil {
		return nil, fmt.Errorf("report address to launcher: %w", err)
	}
	ack := make(chan error, 1)
	done := make(chan error, 1)
	go func() {
		var input [1]byte
		_, err := io.ReadFull(os.Stdin, input[:])
		if err == nil && input[0] != '\n' {
			err = errors.New("invalid launcher acknowledgement")
		}
		ack <- err
		if err != nil {
			return
		}
		_, err = io.Copy(io.Discard, os.Stdin)
		if err != nil {
			err = fmt.Errorf("wait for launcher pipe to close: %w", err)
		}
		done <- err
	}()
	select {
	case <-ctx.Done():
		return nil, nil
	case err := <-ack:
		if errors.Is(err, io.EOF) {
			return nil, nil
		}
		if err != nil {
			return nil, fmt.Errorf("wait for launcher acknowledgement: %w", err)
		}
		return done, nil
	}
}
