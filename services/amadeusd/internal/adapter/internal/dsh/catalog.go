package dsh

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

//go:embed catalog.mjs
var catalogPlugin []byte

type modelCatalog struct {
	Provider     string          `json:"provider"`
	DefaultModel string          `json:"defaultModel"`
	Models       []backend.Model `json:"models"`
}

const sdkFallbackModel = "deepseek-flash"

func (catalog modelCatalog) executionProvider(override string) string {
	if override != "" {
		return override
	}
	if catalog.Provider != "" {
		return catalog.Provider
	}
	return officialProvider
}

func (catalog modelCatalog) executionModel(selected, provider string) (string, error) {
	if selected != "" {
		return selected, nil
	}
	if catalog.DefaultModel != "" {
		return catalog.DefaultModel, nil
	}
	if provider != officialProvider {
		return "", fmt.Errorf("dsh did not report a default model for provider %q; select an explicit model when registering the Agent", provider)
	}
	// SDK initialize requires a model and older dsh versions may not expose a catalog.
	return sdkFallbackModel, nil
}

func (d *Driver) catalogFor(profile string, router bool) modelCatalog {
	if router {
		return d.routerCatalog
	}
	return d.catalogs[profile]
}

func (d *Driver) DiscoverRegistration(ctx context.Context) error {
	if len(d.Options.Command) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	type request struct {
		profile string
		router  bool
	}
	type result struct {
		request
		catalog modelCatalog
		err     error
	}
	profiles := d.Options.Profiles()
	jobs := make(chan request, len(profiles)+1)
	if selectableProfile(d.Options.Profile) {
		jobs <- request{profile: d.Options.Profile}
	}
	jobs <- request{profile: routerProfileName, router: true}
	for _, profile := range profiles {
		if profile != d.Options.Profile {
			jobs <- request{profile: profile}
		}
	}
	count := len(jobs)
	close(jobs)
	results := make(chan result, count)
	for range min(3, count) {
		go func() {
			for job := range jobs {
				catalog, err := d.discoverProfile(ctx, job.profile, job.router)
				results <- result{request: job, catalog: catalog, err: err}
			}
		}()
	}

	d.catalogs = make(map[string]modelCatalog, len(profiles))
	d.routerCatalog = modelCatalog{}
	var failures []error
	for range count {
		found := <-results
		if found.err != nil {
			failures = append(failures, fmt.Errorf("dsh profile %q: %w", found.profile, found.err))
		} else if found.router {
			d.routerCatalog = found.catalog
		} else {
			d.catalogs[found.profile] = found.catalog
		}
	}
	return errors.Join(failures...)
}

func (d *Driver) discoverProfile(ctx context.Context, profile string, router bool) (_ modelCatalog, returnedErr error) {
	if err := ctx.Err(); err != nil {
		return modelCatalog{}, err
	}
	scratch, err := os.MkdirTemp("", "amadeus-dsh-catalog-")
	if err != nil {
		return modelCatalog{}, err
	}
	defer func() { returnedErr = errors.Join(returnedErr, os.RemoveAll(scratch)) }()
	home := d.Options.Home
	environment := []string{
		"AMADEUS_DSH_CATALOG_PROVIDER=" + d.Options.Provider,
		"DSH_TELEMETRY_DISABLED=1",
	}
	routerPatch := ""
	if router {
		home, err = createRouterHome(scratch, home)
		if err != nil {
			return modelCatalog{}, err
		}
		environment = append(environment, "AMADEUS_ROUTER_HISTORY_ROOT="+filepath.Join(scratch, "sessions"))
		routerPatch = "- id: amadeus-thread-tools\n  disabled: true\n"
	}
	module := filepath.Join(scratch, "catalog.mjs")
	if err := os.WriteFile(module, catalogPlugin, 0600); err != nil {
		return modelCatalog{}, err
	}
	path, _ := json.Marshal(filepath.ToSlash(module))
	patch := filepath.Join(scratch, "catalog.yml")
	content := fmt.Sprintf("%s- insert:\n    - id: amadeus-model-catalog\n      name: %s\n", routerPatch, path)
	if err := os.WriteFile(patch, []byte(content), 0600); err != nil {
		return modelCatalog{}, err
	}
	result := filepath.Join(scratch, "result.json")
	environment = append(environment, "DSH_HOME="+home, "AMADEUS_DSH_CATALOG_FILE="+result)
	args := append([]string(nil), d.Options.Command[1:]...)
	args = append(args, "--profile", profile, "--patch", patch)
	cmd := exec.Command(d.Options.Command[0], args...)
	cmd.Dir, cmd.Env = scratch, append(os.Environ(), environment...)
	if err := ctx.Err(); err != nil {
		return modelCatalog{}, err
	}

	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return modelCatalog{}, err
	}
	cmd.Stdin = stdinRead
	scope, err := process.Start(cmd)
	stdinRead.Close()
	if err != nil {
		stdinWrite.Close()
		return modelCatalog{}, err
	}
	defer func() {
		stdinWrite.Close()
		cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_, stopErr := scope.Stop(cleanup)
		returnedErr = errors.Join(returnedErr, stopErr)
	}()
	return awaitCatalog(ctx, scope, result)
}

func awaitCatalog(ctx context.Context, scope *process.Scope, filename string) (modelCatalog, error) {
	poll := time.NewTicker(25 * time.Millisecond)
	defer poll.Stop()
	exited := false
	for {
		data, readErr := os.ReadFile(filename)
		if readErr == nil {
			var catalog modelCatalog
			readErr = json.Unmarshal(data, &catalog)
			if readErr == nil {
				for i := range catalog.Models {
					if catalog.Models[i].ReasoningEfforts == nil {
						catalog.Models[i].ReasoningEfforts = []string{}
					}
				}
				if catalog.DefaultModel == "" && len(catalog.Models) > 0 {
					catalog.DefaultModel = catalog.Models[0].ID
				}
				return catalog, nil
			}
		} else if !errors.Is(readErr, os.ErrNotExist) {
			return modelCatalog{}, readErr
		}
		if exited {
			return modelCatalog{}, errors.Join(errors.New("dsh did not publish a valid model catalog"), scope.WaitError(), readErr)
		}
		select {
		case <-scope.Done():
			// The process may have atomically published its catalog after the last read.
			exited = true
		case <-ctx.Done():
			return modelCatalog{}, ctx.Err()
		case <-poll.C:
		}
	}
}
