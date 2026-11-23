package main

import (
	"context"
	"embed"
	"encoding/json"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/control-plane/internal/project"
)

const version = "0.1.0"

//go:embed web
var webFS embed.FS

func main() {
	var options startup.Options
	flag.StringVar(&options.File, "config", "", "Deployment YAML file (default .amadeus/config.yaml)")
	flag.StringVar(&options.Addr, "addr", "", "Listen address")
	flag.StringVar(&options.DB, "db", "", "Control-plane database path (:memory: for tests)")
	flag.StringVar(&options.NodeDatabase, "node-db", "", "Override the local node database path")
	flag.BoolVar(&options.Managed, "managed", false, "Resolve settings for the local launcher")
	flag.BoolVar(&options.NoNode, "no-node", false, "Resolve settings for a control-plane-only instance")
	flag.StringVar(&options.WorkDir, "work-dir", "", "Override the local node root")
	flag.StringVar(&options.Engine, "engine", "", "Override the local node engine")
	flag.StringVar(&options.NodeExecutable, "node-executable", "", "Node.js executable for the dsh entry point")
	resolveConfig := flag.Bool("resolve-config", false, "Resolve deployment configuration as JSON and exit")
	resolveAuthorization := flag.Bool("resolve-authorization", false, "Resolve the local launcher's authorization settings as JSON and exit")
	resolved := flag.Bool("resolved", false, "Start from an already resolved listen address and database path")
	enrollConfig := flag.String("enroll-config", "", "Enroll node identity from a private deployment YAML file and exit")
	createAccount := flag.Bool("create-account", false, "Create a Web account in the selected database and exit")
	projectMember := flag.String("project-member", "", "Add or remove a project member in the selected database and exit")
	projectID := flag.String("project-id", "", "Project ID for -project-member")
	login := flag.String("login", "", "Login name for -create-account or -project-member")
	displayName := flag.String("display-name", "", "Display name for -create-account")
	flag.Parse()
	if flag.NArg() != 0 {
		log.Fatal("Unexpected positional arguments")
	}
	if *resolveAuthorization && (!options.Managed || *resolveConfig) {
		log.Fatal("-resolve-authorization requires -managed and cannot be combined with -resolve-config")
	}
	if *resolved && (*resolveConfig || *resolveAuthorization || options.File != "") {
		log.Fatal("-resolved requires an already resolved -addr and -db without a config file")
	}
	if *createAccount && *projectMember != "" ||
		(*createAccount || *projectMember != "") && (*resolveConfig || *resolveAuthorization || *resolved || *enrollConfig != "") {
		log.Fatal("Local administration commands cannot be combined with another control-plane mode")
	}
	if !*createAccount && *displayName != "" {
		log.Fatal("-display-name requires -create-account")
	}
	if !*createAccount && *projectMember == "" && *login != "" {
		log.Fatal("-login requires -create-account or -project-member")
	}
	if *projectMember != "" && *projectMember != "add" && *projectMember != "remove" {
		log.Fatal("-project-member expects add or remove")
	}
	if *projectMember == "" && *projectID != "" {
		log.Fatal("-project-id requires -project-member")
	}
	var config startup.Config
	if *resolved {
		config.ControlPlane = startup.ControlPlane{Addr: options.Addr, Database: options.DB}
	} else {
		options.ControlOnly = !*resolveConfig && !*resolveAuthorization
		options.AuthorizationOnly = *resolveAuthorization
		var err error
		config, err = startup.Load(options)
		if err != nil {
			log.Fatal(err)
		}
	}
	if !*resolveAuthorization {
		if err := config.ControlPlane.Validate(); err != nil {
			log.Fatal(err)
		}
	}
	if *resolveConfig || *resolveAuthorization {
		if *resolveConfig && config.Launcher.WithNode {
			if err := config.Node.Validate(options.Managed); err != nil {
				log.Fatal(err)
			}
		}
		if err := json.NewEncoder(os.Stdout).Encode(config); err != nil {
			log.Fatal(err)
		}
		return
	}
	if *createAccount && config.ControlPlane.Database == ":memory:" {
		log.Fatal("-create-account requires a persistent control-plane database")
	}
	if *projectMember != "" && config.ControlPlane.Database == ":memory:" {
		log.Fatal("-project-member requires a persistent control-plane database")
	}
	projects, err := project.Open(config.ControlPlane.Database)
	if err != nil {
		log.Fatalf("Open project store %q: %v", config.ControlPlane.Database, err)
	}
	defer projects.Close()
	if *createAccount {
		created, err := projects.CreateAccount(context.Background(), *login, *displayName)
		if err != nil {
			log.Fatal(err)
		}
		if err := json.NewEncoder(os.Stdout).Encode(created); err != nil {
			log.Fatal("Could not write account credentials to standard output")
		}
		return
	}
	if *projectMember != "" {
		operation := projects.AdminAddProjectMember
		if *projectMember == "remove" {
			operation = projects.AdminRemoveProjectMember
		}
		member, err := operation(context.Background(), *projectID, *login)
		if err != nil {
			log.Fatal(err)
		}
		if err := json.NewEncoder(os.Stdout).Encode(member); err != nil {
			log.Fatal("Could not write project member to standard output")
		}
		return
	}
	if *enrollConfig != "" {
		deployment, err := startup.Load(startup.Options{File: *enrollConfig})
		if err != nil {
			log.Fatal(err)
		}
		node := deployment.Node
		if err := projects.EnrollNode(context.Background(), node.NodeID, node.Name, strings.TrimSpace(node.Token), false); err != nil {
			log.Fatal(err)
		}
		log.Printf("Enrolled node %s", node.NodeID)
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	hub := NewHub()
	go func() {
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				hub.Sweep()
			case <-ctx.Done():
				return
			}
		}
	}()

	static, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatalf("Embedded web assets missing: %v", err)
	}

	server := &http.Server{Addr: config.ControlPlane.Addr, Handler: newHandler(projects, hub, static), ReadHeaderTimeout: 5 * time.Second}
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			log.Printf("Shutdown: %v", err)
		}
	}()
	log.Printf("Control plane listening on http://%s; project database: %s", config.ControlPlane.Addr, config.ControlPlane.Database)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("Control plane stopped: %v", err)
	}
	<-shutdownDone
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("Failed to write response: %v", err)
	}
}
